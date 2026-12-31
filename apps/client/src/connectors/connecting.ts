// src/connectors/connecting.ts -- connecting one account, as the ONE thing its page shows now (src/connectors/account-page.tsx). Nothing is
// worked out on the screen: the step is what the integration last answered, and how the last try ended is what the
// browser kept or came back with. Plain TypeScript (connecting.test.ts).
//
//   setup      the team has no app of its own at the service yet, and this person may make it
//   projects   it is made, and still to be given what it may work with
//   ask        it is not made, and only a manager can
//   sign-in    the person signs in at the service
//   key        they type in what the service gave them
//   page       it is finished at a page of the integration's own
//   connected  the account is there
//   expired    it took too long: start again
//
// A person leaves for the service in setup, projects and sign-in, and comes back in one of the ways of `Stop`. Pressing
// Connect goes straight on to the service (`goesOn`): the page itself is for what the person has to decide or know first,
// and for whoever came back without finishing.

import type {
  AccountConnection,
  AccountMethod,
  SignInSetup,
} from "../api/answers.ts";

type SignInMethod = Extract<AccountMethod, { kind: "sign-in" }>;
type KeyMethod = Extract<AccountMethod, { kind: "fields" }>;

export type Step =
  | { at: "setup"; method: SignInMethod; setup: SignInSetup }
  | {
      at: "projects";
      method: SignInMethod;
      install: NonNullable<SignInSetup["install"]>;
    }
  | { at: "ask"; method: SignInMethod }
  | { at: "sign-in"; method: SignInMethod }
  | { at: "key"; method: KeyMethod }
  | { at: "page"; url: string }
  | { at: "connected"; account: string }
  | { at: "expired" };

/** The step a connection is at. `method`: the way the person goes, of those it offers. */
export function stepOf(
  c: AccountConnection,
  method: AccountMethod | undefined,
): Step {
  if (c.status === "completed")
    return { at: "connected", account: c.account ?? "" };
  if (c.status === "expired" || (!method && !c.url)) return { at: "expired" };
  if (!method) return { at: "page", url: c.url ?? "" };
  if (method.kind === "fields") return { at: "key", method };
  if (!method.ready)
    return method.setup
      ? { at: "setup", method, setup: method.setup }
      : { at: "ask", method };
  return method.setup?.install
    ? { at: "projects", method, install: method.setup.install }
    : { at: "sign-in", method };
}

/** The steps a person leaves this page for. */
type Leaving = "setup" | "projects" | "sign-in";
/**
 * How the last try at a step ended: `unfinished` (they are back and the service said nothing), `cancelled` (they said
 * no there), `failed` (the service did not finish it), or `requested` (an owner at GitHub has to say yes first).
 */
export type Stop = "unfinished" | "cancelled" | "failed" | "requested";

/** What the person pressed for: on through a step to the service, or back to the agent that asked, which is told to go on. */
type Going = "projects" | "sign-in" | "agent";
const isGoing = (v: unknown): v is Going =>
  v === "projects" || v === "sign-in" || v === "agent";

/** What this browser remembers of one connection while the person is away at the service. */
export interface Kept {
  left?: Leaving;
  /** Done once, without asking again. */
  go?: Going | undefined;
  requested?: boolean;
  /** The conversation it was started from. */
  back?: string;
  /** What it is for works by itself, and is turned on once the account is there. */
  start?: boolean | undefined;
}

type Store = Pick<Storage, "getItem" | "setItem">;
const keyOf = (connection: string) => `hq.connecting.${connection}`;
const isLeaving = (v: unknown): v is Leaving =>
  v === "setup" || v === "projects" || v === "sign-in";
/** An address inside this app, and no other. */
const inside = (v: unknown): v is string =>
  typeof v === "string" && /^\/(?![/\\])/.test(v);

export function keptOf(store: Store | null, connection: string): Kept {
  let v: unknown;
  try {
    v = JSON.parse(store?.getItem(keyOf(connection)) ?? "null");
  } catch {
    v = null; // no storage, or nothing readable in it: the page still says what is next
  }
  if (typeof v !== "object" || v === null) return {};
  return {
    ...("left" in v && isLeaving(v.left) ? { left: v.left } : {}),
    ...("go" in v && isGoing(v.go) ? { go: v.go } : {}),
    ...("requested" in v && v.requested === true ? { requested: true } : {}),
    ...("back" in v && inside(v.back) ? { back: v.back } : {}),
    ...("start" in v && v.start === true ? { start: true } : {}),
  };
}

export function keep(
  store: Store | null,
  connection: string,
  more: Kept,
): void {
  try {
    store?.setItem(
      keyOf(connection),
      JSON.stringify({ ...keptOf(store, connection), ...more }),
    );
  } catch {
    /* a browser that keeps nothing loses only the note about the last try */
  }
}

/**
 * Whether the step is gone straight through to the service. An account everyone will use is said to be one first, and
 * where there is more than one way to sign in the person chooses.
 */
export function goesOn(
  step: Step,
  kept: Kept,
  { shared, ways }: { shared: boolean | null; ways: number },
): boolean {
  return (
    step.at === kept.go &&
    (step.at === "projects" || (shared === false && ways === 1))
  );
}

/** How the last try ended, at the step it was made at; null when there was none. `ended`: what the service came back with. */
export function stopOf(
  step: Step,
  kept: Kept,
  ended: string | null,
): Stop | null {
  if (step.at === "projects" && kept.requested) return "requested";
  if (step.at === "sign-in" && (ended === "cancelled" || ended === "failed"))
    return ended;
  return kept.left === step.at ? "unfinished" : null;
}

/**
 * The account an agent's answer asks for: the first address in it that is a connection's, of this app
 * (`/account/<integration>/<connection>`) or of the connectors' own (`/org/<team>/connections/<connection>`, which names
 * no integration). Only the names in it are used, never the address: where the person goes is a page of this app.
 */
export function askedAt(
  text: string,
): { integration: string | null; connection: string } | null {
  for (const [found] of text.matchAll(/https?:\/\/[^\s<>()[\]"'`*]+/g)) {
    const path = URL.canParse(found)
      ? new URL(found).pathname.replace(/[.,;:!]+$/, "")
      : "";
    const own = /^\/account\/([\w-]+)\/([\w-]+)$/.exec(path);
    if (own?.[1] && own[2]) return { integration: own[1], connection: own[2] };
    const theirs = /^\/org\/[\w-]+\/connections\/([\w-]+)$/.exec(path);
    if (theirs?.[1]) return { integration: null, connection: theirs[1] };
  }
  return null;
}
