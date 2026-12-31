// Calls to a gateway and its boards that a board verb makes itself, and how a verb that failed is said.
import { messageOf, statusOf, StatusError } from "../client/errors.ts";
import { refusalText, timedFetch } from "../client/http.ts";

/** Where a verb's calls go, and as whom. */
export interface Access {
  /** A gateway, or a board of it. */
  url: string;
  /** The token; on an open server, the caller's name. */
  bearer: string;
  /** The bearer is a token: it is sent over https only, or to this machine. */
  secret: boolean;
}

/** What a board verb reads and writes. */
export interface Terminal {
  env: NodeJS.ProcessEnv;
  stdout: Pick<NodeJS.WriteStream, "write">;
  stderr: Pick<NodeJS.WriteStream, "write">;
  stdin: () => string;
}

/** A verb that ends with a message and an exit code. */
export class Failure extends Error {
  readonly exitCode: number;
  constructor(message: string, exitCode: number) {
    super(message);
    this.exitCode = exitCode;
  }
}

/** The exit code of a call that failed: 3 for a conflict, else 1. */
export const exitCodeOf = (e: unknown): number => (statusOf(e) === 409 ? 3 : 1);

export const isSignedOut = (e: unknown): boolean =>
  statusOf(e) === 401 || statusOf(e) === 403;

/** One call: the answer's JSON, or an error with the server's own words and status. */
export async function ask<T>(
  { url, bearer, secret }: Access,
  method: string,
  route: string,
  body?: object,
): Promise<T> {
  const res = await timedFetch(`${url}${route}`, {
    method,
    headers: {
      accept: "application/json",
      ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
      ...(body ? { "content-type": "application/json" } : {}),
    },
    body: body && JSON.stringify(body),
    secret,
  });
  const data: unknown = await res.json().catch(() => null);
  if (res.ok) return data as T;
  throw new StatusError(
    data ? refusalText(data) : `the server answered ${res.status}`,
    res.status,
  );
}

/** One line of JSON on stdout. */
export const printJson = (terminal: Terminal, value: unknown): void => {
  terminal.stdout.write(`${JSON.stringify(value)}\n`);
};

/** What is said of a gateway that could not be read. */
export const unreadable = (server: string, e: unknown): string =>
  `${server}: ${isSignedOut(e) ? `not signed in (sign in again with \`hq login --server ${server}\`)` : messageOf(e)}`;
