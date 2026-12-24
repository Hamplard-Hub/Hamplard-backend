import { StellarService, CONTRACT_EVENT_PAGE_LIMIT } from './stellar.service';
import { ConfigService } from '@nestjs/config';

// Note: StellarService.verifyEnrollmentTransaction is removed (dead code, unsafe).
// Enrollment verification should match on txHash, the `student_enrolled` topic and the student address.

describe('StellarService.onModuleInit', () => {
  const createService = (config: Record<string, string | undefined>) =>
    new StellarService({
      get: (key: string) => config[key],
    } as ConfigService);

  it('allows HTTP for localhost RPC endpoints', async () => {
    const service = createService({
      STELLAR_NETWORK: 'testnet',
      STELLAR_RPC_URL: 'http://localhost:8000',
      HAMPLARD_CONTRACT_ID: 'CONTRACT',
    });

    await expect(service.onModuleInit()).resolves.toBeUndefined();
    expect(service.getContractId()).toBe('CONTRACT');
  });

  it('allows HTTP for standalone RPC endpoints and uses the standalone passphrase', async () => {
    const service = createService({
      STELLAR_NETWORK: 'standalone',
      STELLAR_RPC_URL: 'http://stellar-node:8000',
      HAMPLARD_CONTRACT_ID: 'CONTRACT',
    });

    await expect(service.onModuleInit()).resolves.toBeUndefined();
    expect(service.getNetworkPassphrase()).toBe('Standalone Network ; February 2017');
  });

  it('rejects HTTP RPC URLs for mainnet', async () => {
    const service = createService({
      STELLAR_NETWORK: 'mainnet',
      STELLAR_RPC_URL: 'http://localhost:8000',
      HAMPLARD_CONTRACT_ID: 'CONTRACT',
    });

    await expect(service.onModuleInit()).rejects.toThrow(/not allowed for the Stellar mainnet/);
  });

  it('rejects HTTP RPC URLs for remote testnet endpoints', async () => {
    const service = createService({
      STELLAR_NETWORK: 'testnet',
      STELLAR_RPC_URL: 'http://rpc.example.com',
      HAMPLARD_CONTRACT_ID: 'CONTRACT',
    });

    await expect(service.onModuleInit()).rejects.toThrow(/only allowed for localhost or the standalone network/);
  });

  it.each([
    [{ STELLAR_NETWORK: 'typo', STELLAR_RPC_URL: 'https://rpc.example.com', HAMPLARD_CONTRACT_ID: 'CONTRACT' }, /Invalid STELLAR_NETWORK/],
    [{ STELLAR_NETWORK: 'testnet', HAMPLARD_CONTRACT_ID: 'CONTRACT' }, /At least one RPC URL is required/],
    [{ STELLAR_NETWORK: 'testnet', STELLAR_RPC_URL: 'https://rpc.example.com' }, /HAMPLARD_CONTRACT_ID is required/],
  ])('fails fast for invalid or missing configuration', async (config, error) => {
    const service = createService(config);
    await expect(service.onModuleInit()).rejects.toThrow(error);
  });
});

describe('StellarService.fetchContractEvents', () => {
  it('uses the last event paging token instead of startLedger for the next page', async () => {
    const service = new StellarService({} as any);
    const getEvents = jest.fn().mockResolvedValue({ latestLedger: 500, events: [] });
    (service as any).rpcClients = [{ getEvents }];
    (service as any).rpcHealth = new Map([['http://mock-rpc', { url: 'http://mock-rpc', healthy: true }]]);
    (service as any).contractId = 'CONTRACT';

    await service.fetchContractEvents(490);
    await service.fetchContractEvents(501, 'token-99');

    expect(getEvents).toHaveBeenNthCalledWith(1, {
      startLedger: 490,
      filters: [{ type: 'contract', contractIds: ['CONTRACT'] }],
      limit: CONTRACT_EVENT_PAGE_LIMIT,
    });
    expect(getEvents).toHaveBeenNthCalledWith(2, {
      cursor: 'token-99',
      filters: [{ type: 'contract', contractIds: ['CONTRACT'] }],
      limit: CONTRACT_EVENT_PAGE_LIMIT,
    });
  });
});

describe('StellarService USDC/stroops conversions', () => {
  const service = new StellarService({} as any);

  it.each([
    ['0', 0n],
    ['1.5', 15_000_000n],
    ['-1.5', -15_000_000n],
    ['+0.0000001', 1n],
    ['-0.0000001', -1n],
    ['12345678901234567890.1234567', 123456789012345678901234567n],
  ])('converts %s USDC to exact stroops', (input, expected) => {
    expect(service.usdcToStroops(input as string)).toBe(expected);
  });

  it.each(['1.00000001', '1.2.3', 'abc', '', '  ', '0x10'])('rejects malformed USDC amount %s', (input) => {
    expect(() => service.usdcToStroops(input)).toThrow(TypeError);
  });

  it('rejects non-finite numeric USDC input', () => {
    expect(() => service.usdcToStroops(Number.NaN)).toThrow(TypeError);
    expect(() => service.usdcToStroops(Number.POSITIVE_INFINITY)).toThrow(TypeError);
  });

  it.each(['0', '1.5', '-1.5', '0.0000001', '-12345678901234567890.1234567'])
    ('round-trips valid decimal amount %s exactly', (amount) => {
      const stroops = service.usdcToStroops(amount);
      const formatted = service.stroopsToUsdc(stroops, 7);
      expect(service.usdcToStroops(formatted)).toBe(stroops);
    });

  it('formats large positive and negative balances without floating-point loss', () => {
    expect(service.stroopsToUsdc('123456789012345678901234567890', 7))
      .toBe('12345678901234567890123.4567890');
    expect(service.stroopsToUsdc('-123456789012345678901234567890', 7))
      .toBe('-12345678901234567890123.4567890');
  });

  it('rounds to requested decimal places using integer arithmetic', () => {
    expect(service.stroopsToUsdc('14999999')).toBe('1.50');
    expect(service.stroopsToUsdc('-14999999')).toBe('-1.50');
    expect(service.stroopsToUsdc('1234567', 2)).toBe('0.12');
  });

  it('validates stroops and formatting precision', () => {
    expect(() => service.stroopsToUsdc('1.5')).toThrow(TypeError);
    expect(() => service.stroopsToUsdc('1', -1)).toThrow(RangeError);
    expect(() => service.stroopsToUsdc('1', 1.5)).toThrow(RangeError);
  });
});

// ---------------------------------------------------------------------------
// Issue #598 — assertEnvelopeInvokesEnroll
// ---------------------------------------------------------------------------
//
// The private helper is tested indirectly through the public method signature,
// or via (service as any).assertEnvelopeInvokesEnroll to keep the class API
// clean.
//
// We build minimal XDR envelopes using the stellar-sdk to avoid mocking the
// whole XDR layer.

import {
  Keypair,
  TransactionBuilder,
  Account,
  Networks,
  Operation,
  Address,
  nativeToScVal,
  xdr,
} from '@stellar/stellar-sdk';

/** Builds a minimal signed TransactionEnvelope that invokes the given
 *  contract and function with no arguments. */
function buildEnvelope(
  contractId: string,
  functionName: string,
): xdr.TransactionEnvelope {
  const kp = Keypair.random();
  const account = new Account(kp.publicKey(), '0');
  const tx = new TransactionBuilder(account, {
    fee: '100',
    networkPassphrase: Networks.TESTNET,
  })
    .addOperation(
      Operation.invokeContractFunction({
        contract: contractId,
        function: functionName,
        args: [],
      }),
    )
    .setTimeout(30)
    .build();
  tx.sign(kp);
  return tx.toEnvelope();
}

describe('StellarService.assertEnvelopeInvokesEnroll (issue #598)', () => {
  const CONTRACT = 'CDJIU6UAZHU7LUU7W7I2UBXESLOAINQLMG3MNF2DCIDJLTUC64CTSJGL';
  const OTHER    = 'CAH6MM2HE5RAQFSOGRC5N7OWHUZDOMAV2B3XIPMXGXLS4T46Z3QMBDDM';

  const createService = () =>
    new StellarService({
      get: (key: string) =>
        ({ STELLAR_NETWORK: 'testnet', STELLAR_RPC_URL: 'http://localhost:8000', HAMPLARD_CONTRACT_ID: CONTRACT })[key],
    } as any);

  it('passes for a correct contract and enroll function', () => {
    const service = createService();
    const envelope = buildEnvelope(CONTRACT, 'enroll');
    expect(() =>
      (service as any).assertEnvelopeInvokesEnroll(envelope, CONTRACT, 'txhash'),
    ).not.toThrow();
  });

  it('throws when the envelope calls a different contract', () => {
    const service = createService();
    const envelope = buildEnvelope(OTHER, 'enroll');
    expect(() =>
      (service as any).assertEnvelopeInvokesEnroll(envelope, CONTRACT, 'txhash'),
    ).toThrow(/invokes contract/);
  });

  it('throws when the envelope calls a different function name', () => {
    const service = createService();
    const envelope = buildEnvelope(CONTRACT, 'buy_course');
    expect(() =>
      (service as any).assertEnvelopeInvokesEnroll(envelope, CONTRACT, 'txhash'),
    ).toThrow(/invokes function/);
  });
});
