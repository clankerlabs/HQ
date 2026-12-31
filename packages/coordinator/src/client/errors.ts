// What a caught value says. A `catch` hands over `unknown`: these read it without a guess about its type.

/** The words of an error. */
export const messageOf = (e: unknown): string =>
  e instanceof Error ? e.message : String(e);

/** The words of an error with those of its cause, which is where `fetch` says what went wrong. */
export function messageWithCause(e: unknown): string {
  const cause = e instanceof Error ? e.cause : undefined;
  return cause ? `${messageOf(e)}: ${messageOf(cause)}` : messageOf(e);
}

/** One field of an error (`code`, `status`), when it is there. */
export function fieldOf(e: unknown, name: string): unknown {
  return typeof e === "object" && e !== null
    ? (e as Record<string, unknown>)[name]
    : undefined;
}

/** The HTTP status a refusal carries. */
export function statusOf(e: unknown): number | undefined {
  const status = fieldOf(e, "status");
  return typeof status === "number" ? status : undefined;
}

/** An error that carries the HTTP status it came with. */
export class StatusError extends Error {
  readonly status: number | undefined;
  constructor(message: string, status: number | undefined) {
    super(message);
    this.status = status;
  }
}
