/**
 * A failed send. `permanent` means a retry cannot help (a refused address, a
 * missing setting); `reason` is a fixed word for the log, never the provider's
 * own message (which may echo an address).
 */
export class ProviderError extends Error {
  constructor(
    readonly reason: string,
    readonly permanent: boolean,
  ) {
    super(reason);
    this.name = "ProviderError";
  }
}

/** HTTP statuses a retry may fix: timeouts, throttling, the provider's own failures. */
export function httpFailure(prefix: string, status: number): ProviderError {
  const transient = status === 408 || status === 429 || status >= 500;
  return new ProviderError(`${prefix}_http_${status}`, !transient);
}
