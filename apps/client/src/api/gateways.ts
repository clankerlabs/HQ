// src/api/gateways.ts -- a person in two teams uses two gateways from one app.
//
// The app's own gateway is HOME: every route is the unprefixed one it always was. The other gateways the
// operator lists are reached under `/g/<id>` (the Pages worker, apps/client/pages/_worker.ts, job 9),
// each with ITS OWN session cookie that this file never sees: the page holds no token at all, it names
// a gateway by an id and the worker sends the token of that gateway to that gateway's origin only.
//
// What is here, as plain functions (gateways.test.ts):
//   - `scopedFetch`   the fetch of one gateway: `/b/x` becomes `/g/<id>/b/x`; anything that is not a
//                     path of this app's own origin is refused, so no call can name another origin
//   - `readGateways`  the worker's list (`GET /auth/gateways`) as the app uses it
//   - `gatewayPath`   an app address inside a gateway (`/boards/ops` -> `/g/beta/boards/ops`)
//   - `signInPath`    where "Sign in to <gateway>" goes
//
// The merged inbox and the switcher over them are src/api/roster.ts.

/** A gateway as the app uses it; `id` is '' for home. */
import { isObject } from "@clankerlabs/common/core/values";
export interface Gateway {
  readonly id: string;
  readonly label: string;
  readonly home: boolean;
  readonly signedIn: boolean;
}

const ID = /^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/;

/** The id of home. Its routes carry no prefix. */
const HOME = "";

/** Is this a gateway id the worker could serve? (Home, '', is not one: it has no prefix.) */
const isGatewayId = (id: unknown): id is string =>
  typeof id === "string" && ID.test(id);

/** `/g/<id>` for another gateway, '' for home. */
function gatewayBase(id: string | null | undefined): string {
  if (id === HOME || id === null || id === undefined) return "";
  if (!isGatewayId(id)) throw new Error(`not a gateway id: ${String(id)}`);
  return `/g/${id}`;
}

/** An address of the app inside a gateway: `/boards/ops` of `beta` is `/g/beta/boards/ops`. */
const gatewayPath = (id: string | null | undefined, path: string): string =>
  `${gatewayBase(id)}${path}`;

/**
 * `fetch` as one gateway's: every path is the app's own origin's, under the gateway's prefix. A path that
 * names a host (`https://other.example/b`, `//other.example/b`) or does not start with `/` throws: a call
 * made through this function cannot reach any origin but the app's own, where the worker adds the token of
 * THIS gateway and no other.
 */
function scopedFetch<Init, Result>(
  f: (path: string, init?: Init) => Result,
  id: string | null | undefined,
): (path: string, init?: Init) => Result {
  const base = gatewayBase(id);
  return (path, init) => {
    const p = String(path);
    if (!p.startsWith("/") || p.startsWith("//") || p.includes("\\"))
      throw new Error(`a gateway call is a path of this app, not ${p}`);
    return f(base + p, init);
  };
}

/** Where "Sign in to <gateway>" goes (the worker's redirect flow, then back to `next`, a path of this app). */
const signInPath = (id: string | null | undefined, next = "/"): string =>
  `/auth/github/start?${id ? `gateway=${encodeURIComponent(id)}&` : ""}next=${encodeURIComponent(next)}`;

/**
 * The worker's answer to `GET /auth/gateways` as a list: [{id, label, home, signedIn}], home first. An answer
 * that is not that (an error) is the one gateway there always was.
 */
function readGateways(answer: unknown): Gateway[] {
  const list: unknown[] =
    isObject(answer) && Array.isArray(answer.gateways) ? answer.gateways : [];
  const out: Gateway[] = [];
  for (const g of list) {
    if (!isObject(g)) continue;
    const home = g.home === true;
    const id = home ? HOME : isGatewayId(g.id) ? g.id : null;
    if (id === null) continue;
    if (out.some((x) => x.id === id)) continue;
    out.push({
      id,
      label: typeof g.label === "string" && g.label ? g.label : home ? "" : id,
      home,
      signedIn: g.signedIn === true,
    });
  }
  if (!out.some((g) => g.home))
    out.unshift({ id: HOME, label: "", home: true, signedIn: true });
  return out.sort((a, b) => Number(b.home) - Number(a.home));
}

export {
  HOME,
  isGatewayId,
  gatewayBase,
  gatewayPath,
  scopedFetch,
  signInPath,
  readGateways,
};
