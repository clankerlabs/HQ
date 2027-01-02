// src/team/gateways.tsx -- a person in more than one team: which teams (gateways) there are, which of them
// this browser is signed in to, and ONE merged read of their boards and what waits on them.
//
// The list is the worker's (`GET /auth/gateways`, src/api/gateways.ts): the app never holds a token, so "signed in"
// is the worker's word for "it holds a session for that team". One team with one board, or a worker that lists
// none, is the app it always was: nothing here renders and nothing is polled. With two or more teams signed in,
// or more than one board in this one, the roster (src/api/roster.ts) reads every one of them, each through its OWN
// prefixed fetch, so each is asked with its own sign-in; the switcher, the inbox and the tab badge read that one
// snapshot, so what waits on another board is never silent.

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { toast } from "sonner";

import { Button } from "@clankerlabs/common/ui";
import { createApi, type Api } from "@/api/api.ts";
import * as platform from "@/device/platform.ts";
import * as settingsModule from "@/device/settings.ts";
import { GATEWAYS } from "@/copy/index.ts";
import {
  HOME,
  gatewayPath,
  readGateways,
  scopedFetch,
  signInPath,
  type Gateway,
} from "@/api/gateways.ts";
import { elsewhere, readRoster, rowsOf } from "@/api/roster.ts";
import { useApp } from "../app/app-context.tsx";
import { Section } from "../app/screen.tsx";

/** The merged read of every signed-in gateway (src/api/roster.ts). */
type Snapshot = Awaited<ReturnType<typeof readRoster>>;

interface GatewaysValue {
  gateways: Gateway[];
  snapshot: Snapshot | null;
  apiFor: (id: string) => Api;
  /** The open team says which board is open when it has more than one: what waits on the others is read too. */
  setOpenOf: (board: string | null) => void;
}

const POLL_MS = 60000;
const ALONE: Gateway[] = [{ id: HOME, label: "", home: true, signedIn: true }];

/** One gateway's own api: every call is under its prefix, so it carries that gateway's session and no other. */
const apiOf = (id: string): Api =>
  createApi({ fetch: scopedFetch(globalThis.fetch.bind(globalThis), id) });

// The default is the one-team answer: nothing is read, and no other gateway's api is made.
const Ctx = createContext<GatewaysValue>({
  gateways: ALONE,
  snapshot: null,
  apiFor: apiOf,
  setOpenOf: () => {},
});

const labelled = (list: Gateway[]): Gateway[] =>
  list.map((g) => ({
    ...g,
    label: g.label || (g.home ? GATEWAYS.home : g.id),
  }));

export function GatewaysProvider({
  children,
  enabled = true,
}: {
  children?: ReactNode;
  enabled?: boolean;
}) {
  const [gateways, setGateways] = useState<Gateway[]>(ALONE);
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [openOf, setOpenOf] = useState<string | null>(null);
  const [raw] = useState(() => platform.install());
  const apis = useRef(new Map<string, Api>());
  const apiFor = useCallback((id: string): Api => {
    let api = apis.current.get(id);
    if (!api) {
      api = apiOf(id);
      apis.current.set(id, api);
    }
    return api;
  }, []);

  // The list: asked once. Without a session of the home team it is refused, which is the one-team answer.
  useEffect(() => {
    if (!enabled) return undefined;
    let cancelled = false;
    (async () => {
      try {
        const res = await globalThis.fetch("/auth/gateways", {
          credentials: "same-origin",
          headers: { accept: "application/json" },
        });
        const list = res.ok ? readGateways(await res.json()) : ALONE;
        if (!cancelled) setGateways(labelled(list));
      } catch {
        if (!cancelled) setGateways(ALONE);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [enabled]);

  // The merged read: only with two or more teams, or boards, to merge; kept fresh while the tab is looked at.
  const signed = useMemo(
    () => gateways.filter((g) => g.home || g.signedIn),
    [gateways],
  );
  const many = signed.length > 1 || openOf !== null;
  useEffect(() => {
    if (!enabled || !many) {
      setSnapshot(null);
      return undefined;
    }
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const read = async () => {
      const next = await readRoster({
        gateways: signed,
        apiFor,
        seenFor: (g: Gateway, board: string, login: string | null) =>
          settingsModule
            .loadSeen(settingsModule.scoped(raw.storage, login, g.id), board)
            .catch(() => null),
      });
      if (!cancelled) setSnapshot(next);
    };
    const tick = () => {
      read().catch(() => {});
      timer = setTimeout(tick, POLL_MS);
    };
    const back = () => {
      if (document.visibilityState === "visible") read().catch(() => {});
    };
    tick();
    document.addEventListener("visibilitychange", back);
    return () => {
      cancelled = true;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", back);
    };
    // Leaving a board reads again, so what was read there no longer waits.
  }, [enabled, many, signed, apiFor, raw, openOf]);

  const value = useMemo(
    () => ({ gateways, snapshot, apiFor, setOpenOf }),
    [gateways, snapshot, apiFor],
  );
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

const useGateways = () => useContext(Ctx);

/** Called by the open team's shell, which knows its boards: the one open of several, or null when there is one. */
export function useOpenOf(board: string | null): void {
  const { setOpenOf } = useGateways();
  useEffect(() => setOpenOf(board), [board, setOpenOf]);
}

/**
 * The merged view for the screen a person is on: whether rows name their team, this team's name, the boards of
 * the OTHER teams (this one's own are listed live) and what waits on me on any board but the open one.
 */
export function useMerged(openBoard: string | null | undefined) {
  const { gateway } = useApp();
  const { snapshot, gateways } = useGateways();
  const here = gateway || HOME;
  return useMemo(() => {
    const rows = rowsOf(snapshot);
    const tag = (gateways.find((g) => g.id === here) || {}).label || "";
    return {
      labelled: !!snapshot && snapshot.labelled,
      label: tag,
      others: rows.filter((r) => r.gateway !== here),
      items: elsewhere(
        snapshot,
        openBoard ? { gateway: here, board: openBoard } : null,
      ),
    };
  }, [snapshot, gateways, here, openBoard]);
}

/** Where a row of another team goes: its address inside that team. */
export const rowPath = (gateway: string, path: string): string =>
  gatewayPath(gateway, path);

/** Settings: the teams, which this browser is signed in to, and the way in or out of each. Only with more than one. */
export function GatewaysCard() {
  const { gateways, apiFor } = useGateways();
  const { gateway, go } = useApp();
  const here = gateway || HOME;
  if (gateways.length < 2) return null;
  const out = async (g: Gateway) => {
    try {
      await apiFor(g.id).logout();
      globalThis.location.reload();
    } catch {
      toast(GATEWAYS.signOutFailed);
    }
  };
  return (
    <Section title={GATEWAYS.title} testID="gateways">
      <p className="text-sm text-subtle-foreground">{GATEWAYS.body}</p>
      <ul className="flex flex-col divide-y divide-border overflow-clip rounded-(--radius-panel) border border-border">
        {gateways.map((g) => {
          const on = g.home || g.signedIn;
          return (
            <li
              key={g.id || "home"}
              className="flex min-h-12 items-center gap-3 px-3 py-2"
              data-testid={`gateway-${g.id || "home"}`}
              data-signed-in={on ? "yes" : "no"}
            >
              <span className="flex min-w-0 flex-1 flex-col">
                <span className="truncate font-semibold">{g.label}</span>
                <span className="text-xs text-muted-foreground">
                  {on ? GATEWAYS.signedIn : GATEWAYS.signedOut}
                </span>
              </span>
              {on && g.id !== here ? (
                <Button
                  size="sm"
                  variant="outline"
                  data-testid={`gateway-open-${g.id || "home"}`}
                  onClick={() => go(gatewayPath(g.id, "/"))}
                >
                  {GATEWAYS.open}
                </Button>
              ) : null}
              {on && !g.home ? (
                <Button
                  size="sm"
                  variant="outline"
                  data-testid={`gateway-signout-${g.id}`}
                  onClick={() => out(g)}
                >
                  {GATEWAYS.signOut}
                </Button>
              ) : null}
              {!on ? (
                <Button
                  size="sm"
                  data-testid={`gateway-signin-${g.id}`}
                  onClick={() =>
                    globalThis.location.assign(
                      signInPath(g.id, gatewayPath(g.id, "/")),
                    )
                  }
                >
                  {GATEWAYS.signIn}
                </Button>
              ) : null}
            </li>
          );
        })}
      </ul>
    </Section>
  );
}
