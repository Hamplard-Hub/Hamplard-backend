import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { isIP } from 'node:net';
import { StellarNetwork } from '../config/env.validation';
import {
  Networks,
  SorobanRpc,
  Contract,
  TransactionBuilder,
  BASE_FEE,
  Keypair,
  Account,
  Address,
  nativeToScVal,
  scValToNative,
  xdr,
} from '@stellar/stellar-sdk';

export const CONTRACT_EVENT_PAGE_LIMIT = 100;

/** Health status of a single RPC endpoint. */
export interface RpcEndpointHealth {
  url: string;
  healthy: boolean;
  latencyMs?: number;
  lastCheckedAt?: Date;
  lastError?: string;
}

function isStellarNetwork(value: string): value is StellarNetwork {
  return Object.values(StellarNetwork).some((network) => network === value);
}

function validateRpcUrl(
  rpcUrl: string,
  networkName: StellarNetwork,
): { parsedUrl: URL; allowHttp: boolean } {
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(rpcUrl);
  } catch {
    throw new Error(`STELLAR_RPC_URL must be a valid URL: "${rpcUrl}"`);
  }
  if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
    throw new Error('STELLAR_RPC_URL must use HTTP or HTTPS');
  }

  const hostname = parsedUrl.hostname.replace(/^\[|\]$/g, '').toLowerCase().replace(/\.$/, '');
  const isLocalhost =
    hostname === 'localhost' ||
    hostname.endsWith('.localhost') ||
    hostname === '::1' ||
    (isIP(hostname) === 4 && hostname.startsWith('127.'));
  const isHttp = parsedUrl.protocol === 'http:';

  if (isHttp && networkName === StellarNetwork.Mainnet) {
    throw new Error('HTTP RPC URLs are not allowed for the Stellar mainnet');
  }

  const allowHttp = networkName === StellarNetwork.Standalone || isLocalhost;
  if (isHttp && !allowHttp) {
    throw new Error('HTTP RPC URLs are only allowed for localhost or the standalone network');
  }

  return { parsedUrl, allowHttp };
}

/**
 * StellarService
 *
 * Provides:
 *  - Soroban RPC client for querying the Stellar network, with multi-endpoint
 *    failover (issue #600): configure STELLAR_RPC_URLS as a comma-separated
 *    list; falls back to the single STELLAR_RPC_URL for backward compatibility.
 *  - Contract event fetching (EventsService poller)
 *  - Read-only contract simulation (is_enrolled, verify_certificate, etc.)
 *  - USDC / stroops conversion helpers
 *  - RPC health status exposed via getHealthStatus() for the readiness endpoint
 *
 * This service does NOT submit write transactions — all writes are signed
 * by the user's Freighter wallet in the frontend. The admin wallet address
 * (for course approval, mark_completed, issue_certificate) is managed
 * by a separate secure signing service in production.
 */
@Injectable()
export class StellarService implements OnModuleInit {
  private readonly logger = new Logger(StellarService.name);

  /** All configured RPC clients in priority order. */
  private rpcClients: SorobanRpc.Server[] = [];
  /** Tracks last-known health for each client by its URL. */
  private rpcHealth: Map<string, RpcEndpointHealth> = new Map();
  /** Index into rpcClients for the currently active client. */
  private activeIndex = 0;

  private networkPassphrase: string;
  private contractId: string;

  constructor(private readonly config: ConfigService) {}

  async onModuleInit() {
    const networkName = this.config.get<string>('STELLAR_NETWORK', StellarNetwork.Testnet);
    const contractId = this.config.get<string>('HAMPLARD_CONTRACT_ID')?.trim();

    if (!isStellarNetwork(networkName)) {
      throw new Error(
        `Invalid STELLAR_NETWORK "${networkName}". Expected one of: ${Object.values(StellarNetwork).join(', ')}`,
      );
    }
    if (!contractId) {
      throw new Error('HAMPLARD_CONTRACT_ID is required');
    }

    // Resolve RPC URLs: STELLAR_RPC_URLS (comma-separated) takes priority.
    const multiUrls = this.config.get<string>('STELLAR_RPC_URLS');
    const singleUrl = this.config.get<string>('STELLAR_RPC_URL')?.trim();

    const rawUrls: string[] = multiUrls
      ? multiUrls.split(',').map((u) => u.trim()).filter(Boolean)
      : singleUrl
        ? [singleUrl]
        : [];

    if (rawUrls.length === 0) {
      throw new Error('At least one RPC URL is required (STELLAR_RPC_URL or STELLAR_RPC_URLS)');
    }

    for (const rpcUrl of rawUrls) {
      const { allowHttp } = validateRpcUrl(rpcUrl, networkName as StellarNetwork);
      const client = new SorobanRpc.Server(rpcUrl, { allowHttp });
      this.rpcClients.push(client);
      this.rpcHealth.set(rpcUrl, { url: rpcUrl, healthy: true });
    }

    this.contractId = contractId;
    const networkPassphrases: Record<StellarNetwork, string> = {
      [StellarNetwork.Testnet]: Networks.TESTNET,
      [StellarNetwork.Mainnet]: Networks.PUBLIC,
      [StellarNetwork.Futurenet]: Networks.FUTURENET,
      [StellarNetwork.Standalone]: Networks.STANDALONE,
    };
    this.networkPassphrase = networkPassphrases[networkName as StellarNetwork];

    this.logger.log(
      `Stellar connected to ${networkName} with ${rawUrls.length} RPC endpoint(s): ${rawUrls.join(', ')}`,
    );
    this.logger.log(`Hamplard contract: ${this.contractId}`);
  }

  // ----------------------------------------------------------
  // RPC FAILOVER
  // ----------------------------------------------------------

  /**
   * Returns the currently active RPC client.
   * If the active client is marked unhealthy, cycles through the list
   * to find a healthy one (best-effort; wraps around).
   */
  private getActiveClient(): SorobanRpc.Server {
    const urls = Array.from(this.rpcHealth.keys());

    // Try to find a healthy client starting from activeIndex.
    for (let i = 0; i < this.rpcClients.length; i++) {
      const idx = (this.activeIndex + i) % this.rpcClients.length;
      const url = urls[idx];
      if (this.rpcHealth.get(url)?.healthy !== false) {
        this.activeIndex = idx;
        return this.rpcClients[idx];
      }
    }

    // All endpoints are unhealthy — use the first one as a last resort.
    this.activeIndex = 0;
    return this.rpcClients[0];
  }

  /**
   * Execute an RPC call with automatic failover.
   * On failure, marks the current endpoint unhealthy, advances to the next,
   * and retries — until all endpoints have been tried.
   */
  private async withFailover<T>(fn: (client: SorobanRpc.Server, url: string) => Promise<T>): Promise<T> {
    const urls = Array.from(this.rpcHealth.keys());
    const startIndex = this.activeIndex;

    for (let attempt = 0; attempt < this.rpcClients.length; attempt++) {
      const idx = (startIndex + attempt) % this.rpcClients.length;
      const client = this.rpcClients[idx];
      const url = urls[idx];

      try {
        const result = await fn(client, url);
        // Mark healthy on success.
        this.rpcHealth.set(url, {
          url,
          healthy: true,
          lastCheckedAt: new Date(),
          lastError: undefined,
        });
        this.activeIndex = idx;
        return result;
      } catch (error) {
        const errorMsg = error instanceof Error ? error.message : String(error);
        this.logger.warn(`RPC endpoint ${url} failed: ${errorMsg}`);
        this.rpcHealth.set(url, {
          url,
          healthy: false,
          lastCheckedAt: new Date(),
          lastError: errorMsg,
        });

        if (attempt < this.rpcClients.length - 1) {
          this.logger.log(
            `Failing over from ${url} to next available RPC endpoint (attempt ${attempt + 2}/${this.rpcClients.length})`,
          );
        }
      }
    }

    throw new Error(
      `All ${this.rpcClients.length} Stellar RPC endpoint(s) are unavailable. ` +
      `Endpoints tried: ${urls.join(', ')}`,
    );
  }

  // ----------------------------------------------------------
  // RPC HEALTH STATUS
  // ----------------------------------------------------------

  /**
   * Returns the current health status of every configured RPC endpoint.
   * Exposed to the health controller for the readiness check (issue #600).
   */
  getRpcHealthStatus(): { allHealthy: boolean; endpoints: RpcEndpointHealth[] } {
    const endpoints = Array.from(this.rpcHealth.values());
    const allHealthy = endpoints.every((e) => e.healthy);
    return { allHealthy, endpoints };
  }

  /**
   * Probe all configured RPC endpoints and update their health status.
   * Called by the health controller during the readiness check.
   */
  async probeAllEndpoints(): Promise<{ allHealthy: boolean; endpoints: RpcEndpointHealth[] }> {
    const urls = Array.from(this.rpcHealth.keys());

    await Promise.allSettled(
      this.rpcClients.map(async (client, idx) => {
        const url = urls[idx];
        const start = Date.now();
        try {
          await client.getLatestLedger();
          this.rpcHealth.set(url, {
            url,
            healthy: true,
            latencyMs: Date.now() - start,
            lastCheckedAt: new Date(),
            lastError: undefined,
          });
        } catch (error) {
          const errorMsg = error instanceof Error ? error.message : String(error);
          this.rpcHealth.set(url, {
            url,
            healthy: false,
            latencyMs: Date.now() - start,
            lastCheckedAt: new Date(),
            lastError: errorMsg,
          });
        }
      }),
    );

    return this.getRpcHealthStatus();
  }

  // ----------------------------------------------------------
  // RPC ACCESS (backward-compatible)
  // ----------------------------------------------------------

  /** Returns the active RPC client (use withFailover for resilient calls). */
  getClient(): SorobanRpc.Server      { return this.getActiveClient(); }
  getNetworkPassphrase(): string       { return this.networkPassphrase; }
  getContractId(): string              { return this.contractId; }

  async getLatestLedger(): Promise<number> {
    const info = await this.withFailover((client) => client.getLatestLedger());
    return info.sequence;
  }

  // ----------------------------------------------------------
  // EVENT FETCHING
  // ----------------------------------------------------------

  /** Fetch one page of Hamplard contract events. A cursor resumes after its event. */
  async fetchContractEvents(
    startLedger: number,
    cursor?: string,
  ): Promise<SorobanRpc.Api.GetEventsResponse> {
    try {
      return await this.withFailover((client) =>
        client.getEvents({
          ...(cursor ? { cursor } : { startLedger }),
          filters: [
            {
              type: 'contract',
              contractIds: [this.contractId],
            },
          ],
          limit: CONTRACT_EVENT_PAGE_LIMIT,
        }),
      );
    } catch (error) {
      const errorMsg = error instanceof Error ? error.message : String(error);
      this.logger.error(`Failed to fetch events from ${cursor ? 'cursor' : `ledger ${startLedger}`}`, errorMsg);
      throw error;
    }
  }

  // ----------------------------------------------------------
  // READ-ONLY CONTRACT CALLS
  // ----------------------------------------------------------

  /**
   * Simulate a read-only contract call — no gas, no signing.
   * Used to check on-chain state (is_enrolled, verify_certificate).
   */
  async simulateCall(method: string, args: xdr.ScVal[]): Promise<unknown> {
    try {
      const contract = new Contract(this.contractId);
      const dummyKeypair = Keypair.random();
      const dummyAccount = new Account(dummyKeypair.publicKey(), '0');

      const tx = new TransactionBuilder(dummyAccount, {
        fee: BASE_FEE,
        networkPassphrase: this.networkPassphrase,
      })
        .addOperation(contract.call(method, ...args))
        .setTimeout(30)
        .build();

      const simulation = await this.withFailover((client) => client.simulateTransaction(tx));
      if (SorobanRpc.Api.isSimulationError(simulation)) {
        throw new Error(`Simulation error: ${simulation.error}`);
      }
      if (SorobanRpc.Api.isSimulationSuccess(simulation) && simulation.result) {
        return scValToNative(simulation.result.retval);
      }
      return null;
    } catch (error) {
      const errorMsg = error instanceof Error ? error.message : String(error);
      this.logger.error(`simulateCall(${method}) failed`, errorMsg);
      throw error;
    }
  }

  /** Check on-chain whether a student is enrolled in a course */
  async isEnrolledOnChain(studentAddress: string, courseId: string): Promise<boolean> {
    try {
      const { nativeToScVal } = await import('@stellar/stellar-sdk');
      const result = await this.simulateCall('is_enrolled', [
        new Address(studentAddress).toScVal(),
        nativeToScVal(courseId, { type: 'string' }),
      ]);
      return Boolean(result);
    } catch {
      return false;
    }
  }

  /**
   * Read a course's capacity configuration from the contract (issue #637).
   *
   * Calls the contract's `get_course` read method and derives:
   *  - `capacity`        — `Course.max_capacity` (null = unlimited on-chain)
   *  - `capacityMode`    — the contract's `CapacityMode` enum
   *                        ('Lifetime' | 'Concurrent')
   *  - `seatsRemaining`  — capacity minus the counter the mode caps
   *                        (total_enrollments for Lifetime, active_enrollments
   *                        for Concurrent), clamped at 0
   *
   * Returns null when the course is not registered on-chain (get_course
   * yields None) or the simulation fails — callers must not cache nulls
   * produced by a failure.
   */
  async getCourseCapacityOnChain(courseId: string): Promise<{
    capacity: number | null;
    capacityMode: 'Lifetime' | 'Concurrent';
    seatsRemaining: number | null;
    totalEnrollments: number;
    activeEnrollments: number;
  } | null> {
    const result = await this.simulateCall('get_course', [
      nativeToScVal(courseId, { type: 'string' }),
    ]);
    if (!result) return null;

    // scValToNative maps ScMap to a plain object; guard for a Map just in case.
    const course: Record<string, any> = result instanceof Map ? Object.fromEntries(result) : result;

    const capacityMode = this.normalizeCapacityMode(course.capacity_mode);
    const rawCapacity = course.max_capacity;
    const capacity = rawCapacity === null || rawCapacity === undefined ? null : Number(rawCapacity);

    const totalEnrollments = Number(course.total_enrollments ?? 0);
    const activeEnrollments = Number(course.active_enrollments ?? 0);
    const used = capacityMode === 'Concurrent' ? activeEnrollments : totalEnrollments;

    return {
      capacity,
      capacityMode,
      // The contract never goes below zero, but a stale read must not either.
      seatsRemaining: capacity === null ? null : Math.max(0, capacity - used),
      totalEnrollments,
      activeEnrollments,
    };
  }

  /**
   * Normalize the contract's `CapacityMode` unit enum. Soroban encodes
   * fieldless enums as a single-element symbol vector (['Lifetime']); accept
   * a bare symbol/string too so a future encoding change cannot break reads.
   */
  private normalizeCapacityMode(value: any): 'Lifetime' | 'Concurrent' {
    const raw = Array.isArray(value) ? value[0] : value;
    if (typeof raw === 'string' && raw.toLowerCase() === 'concurrent') {
      return 'Concurrent';
    }
    // Unknown/missing value → the contract's documented default.
    return 'Lifetime';
  }

  /** Verify a certificate on-chain */
  async verifyCertificateOnChain(
    certificateId: string,
  ): Promise<{ valid: boolean; error?: { code: string; message: string } }> {
    try {
      const { nativeToScVal } = await import('@stellar/stellar-sdk');
      const result = await this.simulateCall('verify_certificate', [
        nativeToScVal(certificateId, { type: 'string' }),
      ]);
      return { valid: Boolean(result) };
    } catch (error) {
      const err = error as Error & { code?: string };
      this.logger.error(`verifyCertificateOnChain(${certificateId}) failed: ${err.message}`);
      return {
        valid: false,
        error: {
          code: err.code ?? 'UNKNOWN_ERROR',
          message: err.message,
        },
      };
    }
  }

  /**
   * Query the contract for fee breakdown via quote_enrollment simulation.
   * Issue #576: Ensures on-chain quotes match contract rules (fees, surcharges).
   */
  async quoteEnrollment(
    courseId: string,
    amount: number,
  ): Promise<{
    platformFeePercent: number;
    platformFeeAmount: number;
    instructorPayout: number;
    totalPayable: number;
  }> {
    try {
      const { nativeToScVal } = await import('@stellar/stellar-sdk');
      const result = await this.simulateCall('quote_enrollment', [
        nativeToScVal(courseId, { type: 'string' }),
        nativeToScVal(amount, { type: 'i128' }),
      ]);
      
      // Parse the result object from the contract
      if (!result || typeof result !== 'object') {
        throw new Error('Invalid response from contract quote_enrollment');
      }

      const r = result as Record<string, unknown>;
      return {
        platformFeePercent: Number(r['platformFeePercent'] || 0),
        platformFeeAmount: Number(r['platformFeeAmount'] || 0),
        instructorPayout: Number(r['instructorPayout'] || 0),
        totalPayable: Number(r['totalPayable'] || amount),
      };
    } catch (error) {
      this.logger.error(
        `quoteEnrollment(${courseId}, ${amount}) failed: ${error.message}`,
      );
      throw error;
    }
  }

  /**
   * Look up a submitted transaction by hash and report whether it succeeded.
   * Issue #249: Differentiates RPC errors from invalid hashes.
   * Returns null only for NOT_FOUND (hash not found).
   * Throws HttpException(503) for RPC errors (network down, timeouts).
   */
  async getTransactionStatus(
    txHash: string,
  ): Promise<{ status: string; successful: boolean } | null> {
    try {
      const result = await this.withFailover((client) => client.getTransaction(txHash));
      return {
        status: result.status,
        successful: result.status === SorobanRpc.Api.GetTransactionStatus.SUCCESS,
      };
    } catch (error) {
      const err = error as Error;
      // NOT_FOUND means the hash doesn't exist in the ledger
      if (err.message?.includes('NOT_FOUND')) {
        this.logger.warn(`Transaction ${txHash} not found on-chain`);
        return null;
      }

      // Any other error is treated as an RPC/network failure (throw 503)
      this.logger.error(`getTransactionStatus(${txHash}) RPC error: ${err.message}`);
      throw error;
    }
  }

  /**
   * Comprehensive enrollment transaction verification (issue #403, #598).
   *
   * Validates:
   *  1. Transaction succeeded on-chain
   *  2. The transaction envelope invokes `enroll` on the configured
   *     Hamplard contract (not just any contract emitting look-alike events)
   *  3. Student address matches the caller
   *  4. Course ID matches
   *  5. Amount paid >= course price
   *
   * Returns the verified on-chain data (student address, course ID, amount paid).
   * Throws BadRequestException if validation fails.
   */
  async verifyEnrollmentTransaction(
    txHash: string,
    expectedContractId: string,
    expectedStudentAddress: string,
    expectedCourseId: string,
    expectedMinAmount: number,
  ): Promise<{
    studentAddress: string;
    courseId: string;
    amountPaid: number;
    expiryLedger: number | null;
    expiresAt: Date | null;
  }> {
    try {
      const result = await this.withFailover((client) => client.getTransaction(txHash));

      // 1. Tx must have succeeded
      if (result.status !== SorobanRpc.Api.GetTransactionStatus.SUCCESS) {
        this.logger.warn(`Enrollment tx ${txHash} status: ${result.status}`);
        throw new Error(`Transaction did not succeed (status: ${result.status})`);
      }

      // 2. Assert the envelope invokes `enroll` on the configured contract
      //    (issue #598 — prevents a transaction on a different contract from
      //    satisfying verification via look-alike events).
      this.assertEnvelopeInvokesEnroll(result.envelopeXdr, expectedContractId, txHash);

      // Extract and validate contract events
      if (!result.resultXdr) {
        this.logger.warn(`Enrollment tx ${txHash} has no result XDR`);
        throw new Error('Transaction has no result data');
      }

      // Fetch contract events from this transaction
      const events = await this.withFailover((client) =>
        client.getEvents({
          startLedger: result.ledger,
          filters: [{ type: 'contract', contractIds: [this.contractId] }],
          limit: 100,
        }),
      );

      // Look for contract invocation event with enroll method call
      let verifiedData: {
        contractId: string;
        method: string;
        studentAddress: string;
        courseId: string;
        amountPaid: number;
        expiryLedger: number | null;
      } | null = null;

      for (const event of events.events) {
        const anyEvent = event as { type?: string; event?: { topics?: xdr.ScVal[]; data?: xdr.ScVal } };
        if (anyEvent.type === 'contract') {
          const eventData = anyEvent.event;
          if (eventData?.topics && eventData?.data) {
            try {
              // Extract contract ID from event
              const contractIdTopic = eventData.topics?.[0];
              const methodTopic = eventData.topics?.[1];

              if (contractIdTopic) {
                const contractIdFromEvent = scValToNative(contractIdTopic);

                // Verify contract ID matches
                if (contractIdFromEvent !== expectedContractId) {
                  this.logger.warn(
                    `Transaction uses different contract (${contractIdFromEvent} vs ${expectedContractId})`,
                  );
                  continue;
                }

                const methodFromEvent = methodTopic ? scValToNative(methodTopic) : null;

                // Verify method is 'enroll'
                if (methodFromEvent !== 'enroll') {
                  this.logger.warn(`Transaction method is ${methodFromEvent}, not 'enroll'`);
                  continue;
                }

                // Extract enrollment parameters from event data
                const parsed = scValToNative(eventData.data) as {
                  student?: string;
                  courseId?: string;
                  amount?: string;
                };

                // Verify student address
                if (parsed.student !== expectedStudentAddress) {
                  this.logger.warn(
                    `Transaction student (${parsed.student}) ` +
                      `does not match caller (${expectedStudentAddress})`,
                  );
                  throw new Error('Student address mismatch: enrollment is for a different wallet');
                }

                // Verify course ID
                if (parsed.courseId !== expectedCourseId) {
                  this.logger.warn(
                    `Transaction course (${parsed.courseId}) ` +
                      `does not match expected (${expectedCourseId})`,
                  );
                  throw new Error('Course ID mismatch: transaction is for a different course');
                }

                const amountFromTx = Number(parsed.amount ?? '0');
                
                // Verify amount >= minimum (course price)
                if (amountFromTx < expectedMinAmount) {
                  this.logger.warn(
                    `Transaction amount (${amountFromTx}) ` +
                      `is less than course price (${expectedMinAmount})`,
                  );
                  throw new Error(
                    `Insufficient payment: transaction amount (${amountFromTx}) ` +
                      `is less than course price (${expectedMinAmount})`,
                  );
                }

                verifiedData = {
                  contractId: String(contractIdFromEvent),
                  method: String(methodFromEvent),
                  studentAddress: parsed.student,
                  courseId: parsed.courseId,
                  amountPaid: amountFromTx,
                  expiryLedger: StellarService.parseExpiryLedger(parsed),
                };
                break;
              }
            } catch (err) {
              const e = err as Error;
              this.logger.debug(`Failed to parse enrollment event: ${e.message}`);
            }
          }
        }
      }

      if (!verifiedData) {
        throw new Error('No valid enrollment event found in transaction');
      }

      this.logger.log(
        `Enrollment transaction verified: student=${verifiedData.studentAddress} ` +
          `course=${verifiedData.courseId} amount=${verifiedData.amountPaid}`,
      );

      return {
        studentAddress: verifiedData.studentAddress,
        courseId: verifiedData.courseId,
        amountPaid: verifiedData.amountPaid,
        expiryLedger: verifiedData.expiryLedger,
        expiresAt: StellarService.estimateLedgerTime(
          verifiedData.expiryLedger,
          result.ledger,
          result.createdAt,
        ),
      };
    } catch (error) {
      const err = error as Error;
      this.logger.error(`verifyEnrollmentTransaction(${txHash}) failed: ${err.message}`);
      throw error;
    }
  }

  /**
   * Issue #598 — Assert the transaction envelope directly invokes the `enroll`
   * function on `expectedContractId`.
   *
   * This check runs against the signed transaction envelope (not the emitted
   * events) so a transaction calling a different contract — even one that emits
   * matching look-alike events — cannot pass verification.
   *
   * The check is intentionally strict:
   *  - The first operation must be an InvokeHostFunction.
   *  - Its HostFunction must be of type invokeContract.
   *  - The invoked contract address must equal expectedContractId.
   *  - The invoked function name must equal "enroll".
   *
   * A multi-operation transaction or one with a different contract / function
   * causes an immediate rejection.
   */
  private assertEnvelopeInvokesEnroll(
    envelopeXdr: xdr.TransactionEnvelope,
    expectedContractId: string,
    txHash: string,
  ): void {
    let ops: xdr.Operation[];
    try {
      // The envelope wraps a TransactionV1 or FeeBump; normalise to v1.
      const inner =
        envelopeXdr.switch() === xdr.EnvelopeType.envelopeTypeTxFeeBump()
          ? envelopeXdr.feeBump().tx().innerTx().v1().tx()
          : envelopeXdr.v1().tx();
      ops = inner.operations();
    } catch (err) {
      this.logger.warn(`assertEnvelopeInvokesEnroll(${txHash}): cannot parse envelope — ${(err as Error).message}`);
      throw new Error(`Transaction envelope could not be parsed: ${(err as Error).message}`);
    }

    if (ops.length !== 1) {
      throw new Error(
        `Transaction must have exactly one operation, found ${ops.length}`,
      );
    }

    const op = ops[0].body();
    if (op.switch() !== xdr.OperationType.invokeHostFunction()) {
      throw new Error(
        `Transaction operation is not InvokeHostFunction (type: ${op.switch().name})`,
      );
    }

    const hf = op.invokeHostFunctionOp().hostFunction();
    if (hf.switch() !== xdr.HostFunctionType.hostFunctionTypeInvokeContract()) {
      throw new Error(
        `HostFunction is not invokeContract (type: ${hf.switch().name})`,
      );
    }

    const invokeArgs = hf.invokeContract();
    const contractAddress = Address.fromScAddress(invokeArgs.contractAddress()).toString();
    const rawFunctionName = invokeArgs.functionName();
    const functionName =
      Buffer.isBuffer(rawFunctionName)
        ? rawFunctionName.toString('utf8')
        : String(rawFunctionName);

    if (contractAddress !== expectedContractId) {
      this.logger.warn(
        `Envelope contract mismatch: got ${contractAddress}, expected ${expectedContractId} (tx ${txHash})`,
      );
      throw new Error(
        `Transaction invokes contract ${contractAddress}, not the Hamplard contract`,
      );
    }

    if (functionName !== 'enroll') {
      this.logger.warn(
        `Envelope function mismatch: got "${functionName}", expected "enroll" (tx ${txHash})`,
      );
      throw new Error(
        `Transaction invokes function "${functionName}", not "enroll"`,
      );
    }

    this.logger.debug(
      `Envelope check passed: contract=${contractAddress} function=${functionName} (tx ${txHash})`,
    );
  }

  /** Average Stellar ledger close time, used only to translate ledger deltas to time. */
  static readonly LEDGER_SECONDS = 5;

  /**
   * Reads the enrollment expiry ledger from the contract's `enroll` event
   * payload (`expiry_ledger` / `expiryLedger`). Returns null when the contract
   * did not emit one or the value is not a positive integer: expiry is never
   * invented here (issue #638).
   */
  static parseExpiryLedger(payload: any): number | null {
    const raw = payload?.expiry_ledger ?? payload?.expiryLedger;
    if (raw === undefined || raw === null) return null;
    let n: number;
    try {
      n = typeof raw === 'bigint' ? Number(raw) : Number(String(raw));
    } catch {
      return null;
    }
    return Number.isSafeInteger(n) && n > 0 ? n : null;
  }

  /**
   * Translates the on-chain expiry ledger into a wall-clock time anchored on
   * the enrollment transaction's own ledger and close time. This is an
   * estimate (ledgers close roughly every LEDGER_SECONDS); the ledger number
   * stays the authoritative value.
   */
  static estimateLedgerTime(
    expiryLedger: number | null,
    txLedger: number | undefined,
    txCreatedAt: number | string | undefined,
  ): Date | null {
    if (expiryLedger === null || !txLedger || txCreatedAt === undefined) return null;
    const anchor = Number(txCreatedAt);
    if (!Number.isFinite(anchor) || anchor <= 0) return null;
    const date = new Date(
      (anchor + (expiryLedger - txLedger) * StellarService.LEDGER_SECONDS) * 1000,
    );
    return Number.isNaN(date.getTime()) ? null : date;
  }

  // ----------------------------------------------------------
  // USDC UTILITIES
  // ----------------------------------------------------------

  /** Convert stroops (i128 as string/bigint) to human-readable USDC */
  stroopsToUsdc(stroops: string | bigint, decimals = 2): string {
    const raw = typeof stroops === 'bigint' ? stroops.toString() : stroops;
    if (typeof raw !== 'string' || !/^[+-]?\d+$/.test(raw)) {
      throw new TypeError('Stroops must be a base-10 integer');
    }
    if (!Number.isInteger(decimals) || decimals < 0 || decimals > 100) {
      throw new RangeError('USDC decimal places must be an integer between 0 and 100');
    }

    const value = BigInt(raw);
    const negative = value < 0n;
    const absolute = negative ? -value : value;

    if (decimals <= 7) {
      const divisor = 10n ** BigInt(7 - decimals);
      const rounded = (absolute + divisor / 2n) / divisor;
      const scale = 10n ** BigInt(decimals);
      const roundedWhole = rounded / scale;
      const roundedFraction = (rounded % scale).toString().padStart(decimals, '0');
      const formatted =
        decimals === 0 ? roundedWhole.toString() : `${roundedWhole}.${roundedFraction}`;
      return negative && value !== 0n ? `-${formatted}` : formatted;
    }

    const whole = absolute / 10_000_000n;
    const fraction =
      (absolute % 10_000_000n).toString().padStart(7, '0') + '0'.repeat(decimals - 7);
    const formatted = `${whole}.${fraction}`;
    return negative && value !== 0n ? `-${formatted}` : formatted;
  }

  /** Convert human-readable USDC to stroops bigint */
  usdcToStroops(usdc: string | number): bigint {
    if (typeof usdc === 'number' && !Number.isFinite(usdc)) {
      throw new TypeError('USDC amount must be a finite number');
    }

    let input = String(usdc).trim();
    if (typeof usdc === 'number' && /[eE]/.test(input)) {
      const scientific = input.match(/^([+-]?)(\d+)(?:\.(\d*))?[eE]([+-]?\d+)$/);
      if (!scientific) throw new TypeError('USDC amount must be a decimal number');
      const [, sign, whole, fraction = '', exponentText] = scientific;
      const digits = whole + fraction;
      const decimalPosition = whole.length + Number(exponentText);
      if (decimalPosition <= 0) {
        input = `${sign}0.${'0'.repeat(-decimalPosition)}${digits}`;
      } else if (decimalPosition >= digits.length) {
        input = `${sign}${digits}${'0'.repeat(decimalPosition - digits.length)}`;
      } else {
        input = `${sign}${digits.slice(0, decimalPosition)}.${digits.slice(decimalPosition)}`;
      }
    }

    const match = input.match(/^([+-]?)(\d+)(?:\.(\d{0,7}))?$/);
    if (!match) {
      throw new TypeError('USDC amount must be a base-10 decimal with at most 7 fractional digits');
    }

    const [, sign, whole, fraction = ''] = match;
    const stroops = BigInt(whole) * 10_000_000n + BigInt(fraction.padEnd(7, '0') || '0');
    return sign === '-' ? -stroops : stroops;
  }
}
