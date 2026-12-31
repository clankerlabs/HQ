// A board served over loopback HTTP the way the gateway serves one: `board({ backend })` with a
// verifier that reads the bearer as the person's name, behind a path prefix that lets a test add
// the headers a proxy holding the credential would (x-board-can, x-board-profile).
import { createServer } from "node:http";
import { Readable } from "node:stream";
import type { ReadableStream as NodeStream } from "node:stream/web";
import { board } from "@vercel/board";
import { standIn, listen } from "@clankerlabs/common/testing";
import {
  createBoardBackend,
  type BoardBackend,
  type BoardOptions,
} from "../src/board/backend.ts";
import { nodeSeam } from "./board-seam.ts";

type ServerOptions = Extract<Parameters<typeof board>[0], { backend: unknown }>;
type AccessNow = Parameters<BoardBackend["bind"]>[0]["accessNow"];

const MEMBER_CAN: string[] = ["read", "post", "react", "label"];

/** The headers a client sends through the prefix `/h/<base64url json>`: stripped, applied, and gone. */
const PREFIX = /^\/h\/([A-Za-z0-9_-]+)(\/.*)$/;

/**
 * Starts a board named `name` on `seam` and serves it. `owner` is the person who made it: all they
 * may, the rest of the people what a member may, as a gateway board starts.
 */
export async function serveBoard({
  seam = nodeSeam(),
  name = "b",
  owner = "alice",
  options,
  accessNow,
}: {
  seam?: ReturnType<typeof nodeSeam>;
  name?: string;
  owner?: string | null;
  options?: BoardOptions;
  accessNow?: (real: AccessNow) => AccessNow;
} = {}) {
  const backend = createBoardBackend(seam, options);
  if (accessNow) {
    // A test's own answer to "what may this principal do now": `accessNow(real)(principal)`.
    const bind = backend.bind.bind(backend);
    backend.bind = (given) =>
      bind({
        ...given,
        accessNow: accessNow((principal, grants) =>
          given.accessNow(principal, grants),
        ),
      });
  }
  const origin = { value: "http://127.0.0.1:0" };
  const verify: ServerOptions["authenticate"] = async (request) => {
    const token = (request.headers.get("authorization") ?? "").replace(
      /^Bearer /i,
      "",
    );
    return token
      ? {
          id: `gateway:user:${token.toLowerCase()}`,
          kind: "person",
          handle: token.toLowerCase(),
        }
      : null;
  };
  const http = createServer(async (req, res) => {
    let path = req.url;
    const extra = {};
    const prefixed = PREFIX.exec(path!);
    if (prefixed) {
      Object.assign(
        extra,
        JSON.parse(Buffer.from(prefixed[1], "base64url").toString("utf8")),
      );
      path = prefixed[2];
    }
    const body =
      req.method === "GET" || req.method === "HEAD"
        ? undefined
        : Readable.toWeb(req);
    const controller = new AbortController();
    res.on("close", () => controller.abort());
    const response = await server.fetch(
      new Request(new URL(path!, origin.value), {
        method: req.method,
        headers: { ...(req.headers as Record<string, string>), ...extra },
        body,
        duplex: "half",
        signal: controller.signal,
      } as RequestInit),
    );
    const headers: Record<string, string> = {};
    response.headers.forEach((value, key) => (headers[key] = value));
    res.writeHead(response.status, headers);
    if (response.body)
      Readable.fromWeb(response.body as unknown as NodeStream)
        .on("error", () => res.destroy())
        .pipe(res);
    else res.end();
  });
  origin.value = (await listen(http)).url;
  const server = board({
    backend,
    name,
    url: `${origin.value}/b/${name}`,
    basePath: `/b/${name}`,
    authenticate: verify,
  });
  // The grants a gateway board starts with once made: its creator everything, the others a member's.
  if (owner) {
    await server.createGrants([
      { principals: [{ kind: "user", userId: owner }], can: { "*": "all" } },
    ]);
    await server.updateGrant("g1", { can: { "*": standIn(MEMBER_CAN) } });
  }
  const url = `${origin.value}/b/${name}`;
  return {
    seam,
    backend,
    server,
    url,
    origin: origin.value,
    /** A handle on the board as `who`, with `headers` on every request, through the same server. */
    as(who: string, headers = {}) {
      // The client sends a token of its own (BOARD_TOKEN, read at each request); the proxy replaces it with `who`.
      const prefix = `/h/${Buffer.from(JSON.stringify({ ...headers, authorization: `Bearer ${who}` })).toString("base64url")}`;
      process.env.BOARD_TOKEN = "placeholder";
      return withEnv({ BOARD_URL: `${origin.value}${prefix}/b/${name}` }, () =>
        board(),
      );
    },
    async close() {
      http.closeAllConnections();
      await new Promise((resolve) => http.close(resolve));
      backend.release();
    },
  };
}

/** `make()` with these variables set: a client reads them when it is made. */
function withEnv(
  env: Record<string, string>,
  make: () => ReturnType<typeof board>,
) {
  const before = Object.fromEntries(
    Object.keys(env).map((key) => [key, process.env[key]]),
  );
  Object.assign(process.env, env);
  try {
    return make();
  } finally {
    for (const [key, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}
