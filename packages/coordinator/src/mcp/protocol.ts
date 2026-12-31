// The words of the Model Context Protocol this server uses, and the answers its parts share.

// The revisions this server speaks, newest first.
export const PROTOCOL_VERSIONS = ["2026-07-28", "2025-11-25", "2025-06-18"];
// From this revision on there is no handshake: every request names its revision and the client's
// capabilities in its `_meta`, and each is answered on its own (`server/discover` says what is served).
// The older revisions are agreed once with `initialize`: an asked one that is here is echoed, any other
// is answered with the newest of them, and the client decides whether it can go on.
const STATELESS_SINCE = "2026-07-28";
export const PER_REQUEST = PROTOCOL_VERSIONS.filter(
  (v) => v >= STATELESS_SINCE,
);
export const HANDSHAKE = PROTOCOL_VERSIONS.filter((v) => v < STATELESS_SINCE);
// From this revision on an error may leave `id` out when the request's id could not be read. Before
// it an error needs an id, so there is no valid line to write for such a request.
export const ERROR_WITHOUT_ID_SINCE = "2025-11-25";
// The `_meta` keys the protocol reserves, from `2026-07-28`.
export const VERSION_KEY = "io.modelcontextprotocol/protocolVersion";
export const CAPABILITIES_KEY = "io.modelcontextprotocol/clientCapabilities";
export const SERVER_INFO_KEY = "io.modelcontextprotocol/serverInfo";
export const SUBSCRIPTION_KEY = "io.modelcontextprotocol/subscriptionId";
// The one error code of `2026-07-28` this server writes: a revision it does not speak per request.
export const UNSUPPORTED_PROTOCOL_VERSION = -32022;

// JSON-RPC's error codes.
export const PARSE_ERROR = -32700;
export const INVALID_REQUEST = -32600;
export const METHOD_NOT_FOUND = -32601;
export const INVALID_PARAMS = -32602;
export const INTERNAL_ERROR = -32603;

export type RequestId = string | number;
interface RpcError {
  code: number;
  message: string;
  data?: unknown;
}
/** What a request is answered with. */
export type Outcome =
  | { result: Record<string, unknown>; error?: undefined }
  | { error: RpcError };

export const invalid = (message: string): Outcome => ({
  error: { code: INVALID_PARAMS, message },
});

/** Every list is one page, so no cursor is handed out and none is known. */
export const pageProblem = ({
  cursor,
}: Record<string, unknown>): Outcome | null =>
  cursor === undefined || cursor === null ? null : invalid("Invalid cursor");
