/**
 * Helper to suppress errors in fire-and-forget operations while logging warnings.
 * Use when an operation must not throw but failures should be logged for diagnostics.
 *
 * Example:
 *   await somePromise().catch(silentError(logger, 'operation', key));
 */
export function silentError(
  logger: any,
  operation: string,
  key?: string,
): (err: Error) => undefined {
  return (err: Error) => {
    const context = key ? ` (${key})` : '';
    logger.warn(`${operation}${context} failed: ${err.message}`);
    return undefined;
  };
}
