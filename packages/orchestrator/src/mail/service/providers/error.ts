/**
 * A failed send. `permanent` means a retry cannot help (a refused address, a
 * missing setting); `reason` is a fixed word for the log, never the provider's
 * own message (which may echo an address).
 */
export class ProviderError extends Error {
  readonly reason: string;
  readonly permanent: boolean;

  constructor(reason: string, permanent: boolean) {
    super(reason);
    this.reason = reason;
    this.permanent = permanent;

    this.name = "ProviderError";
  }
}

/** HTTP statuses a retry may fix: timeouts, throttling, the provider's own failures. */
export function httpFailure(prefix: string, status: number): ProviderError {
  const transient = status === 408 || status === 429 || status >= 500;
  return new ProviderError(`${prefix}_http_${status}`, !transient);
}
