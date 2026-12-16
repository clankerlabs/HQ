/**
 * The HTTP error envelope every service built on this package answers and every client reads:
 *
 *     { "error": { "code": "<CODE>", "message": "<prose>", "details"?: { ... } } }
 *
 * `code` is stable and machine-readable: a client branches on it and may translate it.
 * `message` is prose that may be reworded at any time; branching on it is a bug.
 * `details` carries structured context (`{ field, rule }` for a validation failure).
 *
 * ZERO imports, on purpose: this file is bundled into a Worker, a Durable Object, a
 * React Native client and a Node server alike. Anything runtime-specific lives beside
 * the runtime that needs it.
 *
 * The codes here are the ones EVERY product can answer. A product adds its own with
 * `defineErrorCodes` and keeps the functions.
 */
export const ErrorCodes = {
  /** Not signed in. 401. */
  UNAUTHORIZED: "UNAUTHORIZED",
  /** Signed in, but not allowed this. 403. */
  FORBIDDEN: "FORBIDDEN",
  NOT_FOUND: "NOT_FOUND",
  INVALID_INPUT: "INVALID_INPUT",
  /** Field validation: ONE code for the family, the field and the rule in `details`. */
  VALIDATION_FAILED: "VALIDATION_FAILED",
  RATE_LIMITED: "RATE_LIMITED",
  ALREADY_EXISTS: "ALREADY_EXISTS",
  /** A resource that was valid has passed its expiry. 410. */
  EXPIRED: "EXPIRED",
  /** The request conflicts with the resource's current state. 409. */
  CONFLICT: "CONFLICT",
  /** More bytes than the route accepts. 413. */
  PAYLOAD_TOO_LARGE: "PAYLOAD_TOO_LARGE",
  /** Sign-in refused: this deployment admits members of its organisations only. 403. */
  ORG_MEMBERSHIP_REQUIRED: "ORG_MEMBERSHIP_REQUIRED",
  /**
   * The credential is valid but its person holds no active access. 403, not 402: access is
   * arranged, not paid for, and retrying changes nothing.
   */
  ACCESS_REQUIRED: "ACCESS_REQUIRED",
  /** A dependency we proxy to is unreachable or unconfigured. 502, 503, 504. */
  SERVICE_UNAVAILABLE: "SERVICE_UNAVAILABLE",
  /** The outer catch of a route. 500. */
  INTERNAL_ERROR: "INTERNAL_ERROR",
} as const;

export type ErrorCode = (typeof ErrorCodes)[keyof typeof ErrorCodes];

/** A table of codes: the shared ones, or a product's wider one. */
export type ErrorCodeTable = Readonly<Record<string, string>>;

/** The shared codes plus a product's own, one table. */
export function defineErrorCodes<const T extends ErrorCodeTable>(
  extra: T,
): typeof ErrorCodes & T {
  return { ...ErrorCodes, ...extra };
}

export interface ErrorEnvelope<C extends string = string> {
  code: C;
  message: string;
  details?: Record<string, unknown>;
}

export interface ErrorBody<C extends string = string> {
  error: ErrorEnvelope<C>;
}

/** The body every HTTP error returns. */
export function errorBody<C extends string>(
  code: C,
  message: string,
  details?: Record<string, unknown>,
): ErrorBody<C> {
  return { error: details ? { code, message, details } : { code, message } };
}

/** Is `value` a member of `codes` (the shared table unless a product's is given)? */
export function isErrorCode<T extends ErrorCodeTable>(
  value: unknown,
  codes: T = ErrorCodes as unknown as T,
): value is T[keyof T] {
  return (
    typeof value === "string" &&
    Object.prototype.hasOwnProperty.call(codes, value)
  );
}

/** The code a bare HTTP status implies. */
const STATUS_CODES: Readonly<Record<number, ErrorCode>> = {
  400: ErrorCodes.INVALID_INPUT,
  401: ErrorCodes.UNAUTHORIZED,
  403: ErrorCodes.FORBIDDEN,
  404: ErrorCodes.NOT_FOUND,
  409: ErrorCodes.CONFLICT,
  410: ErrorCodes.EXPIRED,
  413: ErrorCodes.PAYLOAD_TOO_LARGE,
  429: ErrorCodes.RATE_LIMITED,
  502: ErrorCodes.SERVICE_UNAVAILABLE,
  503: ErrorCodes.SERVICE_UNAVAILABLE,
  504: ErrorCodes.SERVICE_UNAVAILABLE,
};

export interface CodeForStatusOptions {
  /** The table `code` is checked against (a product's own, else the shared one). */
  codes?: ErrorCodeTable;
  /** A product's own status mapping, consulted before the shared one. */
  byStatus?: Readonly<Record<number, string>>;
}

/**
 * A real code the caller already holds beats the one a bare status implies; a status
 * alone is a lossy default (every unmapped status is INTERNAL_ERROR).
 */
export function codeForStatus(
  status: number,
  code?: unknown,
  opts: CodeForStatusOptions = {},
): string {
  if (isErrorCode(code, opts.codes ?? ErrorCodes)) return code;
  return (
    opts.byStatus?.[status] ?? STATUS_CODES[status] ?? ErrorCodes.INTERNAL_ERROR
  );
}

/** `new Response(errorBody(...))`: the one way a Worker answers an error. */
export function errorResponse(
  status: number,
  message: string,
  code: string = codeForStatus(status),
  extraHeaders: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(errorBody(code, message)), {
    status,
    headers: { "Content-Type": "application/json", ...extraHeaders },
  });
}

/**
 * The envelope in a response body, whichever shape it has: the one above, or the FLAT
 * form `{ error: "<prose>", code?, detail? }` an older service may still answer.
 * `null` when the body is neither. The flat form is read so a client can move before the
 * last server has; it is never written here.
 */
export function readErrorEnvelope(
  body: unknown,
  status?: number,
): ErrorEnvelope | null {
  if (!body || typeof body !== "object") return null;
  const b = body as Record<string, unknown>;
  const error = b.error;
  if (error && typeof error === "object") {
    const e = error as Record<string, unknown>;
    if (typeof e.code !== "string") return null;
    const details =
      e.details && typeof e.details === "object"
        ? (e.details as Record<string, unknown>)
        : undefined;
    return {
      code: e.code,
      message: typeof e.message === "string" ? e.message : "",
      ...(details ? { details } : {}),
    };
  }
  if (
    typeof error === "string" ||
    typeof b.code === "string" ||
    typeof b.detail === "string"
  ) {
    const message =
      typeof b.detail === "string"
        ? b.detail
        : typeof error === "string"
          ? error
          : status !== undefined
            ? `HTTP ${status}`
            : "";
    return {
      code: typeof b.code === "string" ? b.code : codeForStatus(status ?? 500),
      message,
    };
  }
  return null;
}

/** What a client throws for a refused request: the status, the code to branch on, the prose. */
export class ApiError extends Error {
  override readonly name = "ApiError";
  readonly status: number;
  readonly code: string;
  readonly details?: Record<string, unknown>;
  constructor(
    status: number,
    code: string,
    message: string,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }

  /** From a parsed response body of either shape; a body that is neither gets the status's code. */
  static fromResponse(status: number, body: unknown): ApiError {
    const env = readErrorEnvelope(body, status);
    return new ApiError(
      status,
      env?.code ?? codeForStatus(status),
      env?.message || `the server answered HTTP ${status}`,
      env?.details,
    );
  }
}
