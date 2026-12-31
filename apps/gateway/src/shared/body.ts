// Bodies are read to a limit, whatever their headers claim.
import { concat } from "./encoding.ts";

/** The most a request body may hold on the JSON routes (boards and the hook ingress have their own limits). */
export const BODY_MAX_BYTES = 2 * 1024 * 1024;

/** The most a request to a board may hold: a file is at most 4 MB (the protocol's own limit) and its envelope a little more. */
export const BOARD_BODY_MAX_BYTES = 8 * 1024 * 1024;

/** The bytes of a stream, or null when there are more than `max`: it is then read no further. */
export async function readBounded(
  stream: ReadableStream<Uint8Array> | null,
  max: number,
): Promise<Uint8Array<ArrayBuffer> | null> {
  if (!stream) return new Uint8Array();
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return concat(...chunks);
    size += value.length;
    if (size > max) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
}

/**
 * The request with its body bounded, or null when it is larger than `max`: the same request when its declared length is
 * within the limit, a copy in memory when it declared none. A body is read only after this has said yes, so a caller that
 * streams megabytes into JSON.parse is told 413 first.
 */
export async function boundedBody(
  request: Request,
  max = BODY_MAX_BYTES,
): Promise<Request | null> {
  if (request.method === "GET" || request.method === "HEAD" || !request.body)
    return request;
  const declared = request.headers.get("content-length");
  if (declared !== null && /^\d+$/.test(declared))
    return Number(declared) > max ? null : request;
  const bytes = await readBounded(request.body, max);
  return bytes && new Request(request, { body: bytes });
}
