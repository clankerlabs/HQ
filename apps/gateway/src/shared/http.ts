// The answers this server gives. One shape of an error for its own routes (`{error, code, detail}`); the boards answer
// in the open board protocol's (`{error: {code, message}}`), and `refusal` says both at once where either client may ask.

const JSON_TYPE = "application/json; charset=utf-8";

export const json = (
  data: unknown,
  status = 200,
  headers: Record<string, string> = {},
): Response =>
  new Response(`${JSON.stringify(data)}\n`, {
    status,
    headers: {
      "content-type": JSON_TYPE,
      "cache-control": "no-store",
      ...headers,
    },
  });

export const fail = (
  status: number,
  code: string,
  detail: string,
  extra: object = {},
  headers: Record<string, string> = {},
): Response => json({ error: detail, code, detail, ...extra }, status, headers);

export const refusal = (
  status: number,
  code: string,
  message: string,
  extra: object = {},
  headers: Record<string, string> = {},
): Response =>
  json(
    { error: { code, message }, code, detail: message, ...extra },
    status,
    headers,
  );

/** The open board protocol's own error. */
export const envelope = (
  status: number,
  code: string,
  message: string,
): Response => json({ error: { code, message } }, status);

export const noContent = (): Response =>
  new Response(null, { status: 204, headers: { "cache-control": "no-store" } });

/** Plain text, for a browser or for an agent's context; never cached. */
export const text = (
  body: string,
  status = 200,
  headers: Record<string, string> = {},
): Response =>
  new Response(body, {
    status,
    headers: {
      "content-type": "text/plain; charset=utf-8",
      "cache-control": "no-store",
      ...headers,
    },
  });

/** A no to the caller, thrown from wherever it is known: a status, a stable code and a sentence. */
export class Refused extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, detail: string) {
    super(detail);
    this.name = new.target.name;
    this.status = status;
    this.code = code;
  }
}

/**
 * The answer for a caught error. Anything but a `Refused` is something nobody planned for: a stable code and no text (an
 * exception's message can name a table, a path or a peer), with the detail in the server's log. `answer` is the shape.
 */
export function errorAnswer(
  where: string,
  e: unknown,
  answer: typeof fail | typeof refusal = fail,
): Response {
  if (e instanceof Refused) return answer(e.status, e.code, e.message);
  console.error(
    JSON.stringify({
      gateway: "internal",
      where,
      error: messageOf(e).slice(0, 500),
    }),
  );
  return answer(500, "internal", "internal error");
}

/** What a caught value says of itself. */
export const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/** The token of an `Authorization: Bearer` header, or null. */
export function bearer(request: Request): string | null {
  const header = request.headers.get("authorization") ?? "";
  return header.toLowerCase().startsWith("bearer ")
    ? header.slice(7).trim()
    : null;
}

/** One spelling of a path: runs of slashes collapsed and none at the end. */
export const canonicalPath = (pathname: string): string =>
  pathname.replace(/\/{2,}/g, "/").replace(/(.)\/+$/, "$1");
