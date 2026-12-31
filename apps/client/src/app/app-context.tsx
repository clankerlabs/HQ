// src/app/app-context.tsx -- who is signed in, the server's defaults and what
// this browser remembers.  What is LIVE -- the board, the agents, the
// repositories -- is the chat provider's (src/chat/chat-provider.tsx), one
// level below.  Everything both use (api.ts, board-feed.ts, socket.ts,
// chat-store.ts, settings.ts) is plain TypeScript with no React and no DOM,
// tested under `node --test`.
//
// The session is a lifecycle (src/session/session-lifecycle.ts, driven by src/session/session-control.ts):
// it is asked again when the person comes back to the tab, so an ended sign-in is learned
// in seconds; an ended one leaves the screen where it is, with what was typed, and offers
// "Sign in again"; signing out waits for the cookie to be cleared and says so honestly when
// it could not be. What this browser remembers is kept per person (settings.ts `scoped`).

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
import { navigate as browserNavigate } from "wouter/use-browser-location";
import { toast } from "sonner";

import { Button } from "@clankerlabs/common/ui";
import * as platform from "@/device/platform.ts";
import * as settingsModule from "@/device/settings.ts";
import type { AuthConfig, WhoAmI } from "@/api/answers.ts";
import { createApi, type Api } from "@/api/api.ts";
import { gatewayBase, scopedFetch, signInPath } from "@/api/gateways.ts";
import { LOGIN, LOGIN_PATH } from "@/copy/index.ts";
import { safeNext } from "@/session/safe-next.ts";
import {
  createSession,
  type SessionControl,
  type SessionSnapshot,
} from "@/session/session-control.ts";
import { messageOf } from "@/api/failure.ts";
import { dropPush } from "../device/push.ts";

/** Who is signed in, as the server's who-am-I answers. */
export type Me = WhoAmI;
type SessionController = SessionControl<Me>;
type Snapshot = SessionSnapshot<Me>;

/** What this browser remembers (src/device/settings.ts), for the person who is signed in. */
export type AppSettings = Awaited<ReturnType<typeof settingsModule.load>>;
/** What the screens that read `session` know of it (the gate's fatal panel, the login route). */
type SessionView =
  | { state: "signed-out" }
  | { state: "error"; error: Snapshot["error"]; denied: Snapshot["denied"] }
  | {
      state: "signed-in";
      me: Snapshot["me"];
      expired: boolean;
      signingOut: boolean;
    };
/** The server's defaults (`/auth/config`), or `{ error }` when they could not be read. */
export interface AppConfig extends AuthConfig {
  error?: string;
}
type NavigateOptions = Parameters<typeof browserNavigate>[1];

const hostOf = (
  raw: ReturnType<typeof platform.install>,
  login: string | null,
  gateway: string,
) => ({
  ...raw,
  storage: settingsModule.scoped(raw.storage, login, gateway),
});
/** The app's injected host primitive: storage, scoped to the person. */
type Host = ReturnType<typeof hostOf>;

export interface AppValue {
  api: Api;
  host: Host;
  settings: AppSettings | null;
  config: AppConfig | null;
  workspace: string;
  session: SessionView | null;
  me: Me | null;
  authReady: boolean;
  expired: boolean;
  signedOut: () => void;
  ensureSession: SessionController["ensure"];
  remember: (next: Partial<AppSettings>) => Promise<void>;
  signOut: () => Promise<void>;
  retry: () => void;
  gateway: string | null;
  navigate: (to: string, opts?: NavigateOptions) => void;
  go: (to: string, opts?: NavigateOptions) => void;
}

const Ctx = createContext<AppValue | null>(null);

// A same-origin path to return to after sign-in, or '/' (src/session/safe-next.ts).
export { safeNext };

// The sign-in has ended while the app is open: a line over the top that keeps the screen
// (and what is typed on it) and offers the way back in.
function Expired({ gateway }: { gateway: string }) {
  const again = () => {
    const loc = globalThis.location;
    const next = safeNext(loc.pathname + (loc.search || ""));
    loc.assign(signInPath(gateway, next));
  };
  return (
    <div
      role="alert"
      data-testid="session-expired"
      className="fixed inset-x-0 top-0 z-[60] flex items-center gap-3 border-b border-destructive bg-card px-4 py-2 pt-[max(0.5rem,env(safe-area-inset-top))] shadow-md"
    >
      <span className="min-w-0 flex-1 text-sm text-destructive">
        {LOGIN.expired}
      </span>
      <Button
        size="sm"
        onClick={again}
        data-testid="session-sign-in-again"
        className="shrink-0 pointer-coarse:h-11"
      >
        {LOGIN.signInAgain}
      </Button>
    </div>
  );
}

// `paused` is the login screen: the settings are read, but nothing reads a
// workspace -- there is no session yet.
// `gateway` is the id of another gateway of this person's (src/api/gateways.ts): the app inside `/g/<id>` is the
// same app asking that gateway, with that gateway's own sign-in, its own remembered board and its own marks.
// Home ('') is the one it always was.
interface ProviderProps {
  children?: ReactNode;
  paused?: boolean;
  gateway?: string;
}

export function AppProvider({
  children,
  paused = false,
  gateway = "",
}: ProviderProps) {
  const [raw] = useState(() => platform.install());
  const [settings, setSettings] = useState<AppSettings | null>(null);
  const [config, setConfig] = useState<AppConfig | null>(null);
  const [, changed] = useState(0);
  const [boot, setBoot] = useState(0);
  const leaving = useRef(false);
  const ctl = useRef<SessionController | null>(null);

  // One client for the tab. Any call it makes that comes back 401 tells the session so (a
  // sign-in that ended is learned by whatever noticed first); who-am-I and sign-out answer for
  // themselves.
  const api = useMemo(() => {
    const base = globalThis.fetch.bind(globalThis);
    const prefix = gatewayBase(gateway);
    return createApi({
      fetch: scopedFetch(
        async (path: RequestInfo | URL, init?: RequestInit) => {
          const res = await base(path, init);
          if (
            res.status === 401 &&
            ctl.current &&
            !String(path).startsWith(`${prefix}/auth/`)
          )
            ctl.current.unauthorized();
          return res;
        },
        gateway,
      ),
    });
  }, [gateway]);
  if (!ctl.current) {
    ctl.current = createSession<Me>({
      whoami: () => api.whoami(),
      logout: () => api.logout(),
      onChange: () => changed((n) => n + 1),
    });
  }
  const sc: SessionController = ctl.current;
  const snap = sc.snapshot();
  const login =
    snap.me &&
    (snap.state === "signed_in" ||
      snap.state === "expired" ||
      snap.state === "signing_out")
      ? snap.me.login
      : null;

  // What this browser remembers belongs to the person: nothing is read or kept before they are known.
  const host = useMemo(
    () => hostOf(raw, login, gateway),
    [raw, login, gateway],
  );
  useEffect(() => {
    if (!login) {
      setSettings(null);
      return undefined;
    }
    let cancelled = false;
    settingsModule.load(host.storage).then((s) => {
      if (!cancelled) setSettings(s);
    });
    return () => {
      cancelled = true;
    };
  }, [host, login]);

  // The server's defaults, and who is signed in.  Asked once per boot (and again on retry).
  useEffect(() => {
    let cancelled = false;
    api.config().then(
      (cfg) => !cancelled && setConfig(cfg),
      (e: unknown) => !cancelled && setConfig({ error: messageOf(e) }),
    );
    return () => {
      cancelled = true;
    };
  }, [api, boot]);
  useEffect(() => {
    sc.check({ force: true });
  }, [sc]);

  // Back to the tab (focus, visibility, a page restored from the back button, the network
  // back): ask again whether the sign-in still stands. Throttled by the controller.
  useEffect(() => {
    const ask = () => {
      if (
        typeof document === "undefined" ||
        document.visibilityState === "visible"
      )
        sc.check();
    };
    document.addEventListener("visibilitychange", ask);
    globalThis.addEventListener("focus", ask);
    globalThis.addEventListener("pageshow", ask);
    globalThis.addEventListener("online", ask);
    return () => {
      document.removeEventListener("visibilitychange", ask);
      globalThis.removeEventListener("focus", ask);
      globalThis.removeEventListener("pageshow", ask);
      globalThis.removeEventListener("online", ask);
    };
  }, [sc]);

  // A session that is over for good (the first answer was 401, or signing out) on any screen but
  // the login one goes to the login. A fresh document, so the worker's gate sees the request.
  useEffect(() => {
    if (paused || snap.state !== "signed_out" || leaving.current) return;
    const loc = globalThis.location;
    if (!loc || loc.pathname === LOGIN_PATH) return;
    const next = safeNext(loc.pathname + (loc.search || ""));
    // Another gateway has its own sign-in: the worker's redirect flow for it, which comes back here.
    if (gateway) {
      leaving.current = true;
      loc.replace(signInPath(gateway, next));
      return;
    }
    loc.replace(
      next === "/"
        ? LOGIN_PATH
        : `${LOGIN_PATH}?next=${encodeURIComponent(next)}`,
    );
  }, [paused, snap.state, gateway]);

  // The one workspace the server's fleet coordinates in (`/auth/config`); its
  // board is the board of the same name.
  const workspace = (config && config.workspace) || "";

  const persist = useCallback(
    async (next: Partial<AppSettings>) => {
      const merged = Object.assign({}, settings, next);
      await settingsModule.save(host.storage, merged);
      setSettings(merged);
      return merged;
    },
    [settings, host],
  );

  const signOut = useCallback(async () => {
    leaving.current = true;
    // This device hears nothing more of the person's agents; a slow network does not hold the sign-out.
    if (!gateway)
      await Promise.race([
        dropPush(api, workspace),
        new Promise((done) => setTimeout(done, 2000)),
      ]);
    const r = await sc.signOut();
    if (r === "signed_out") {
      // Signing out of another gateway leaves the others as they are: back to Settings, where it is listed.
      globalThis.location.replace(gateway ? "/you" : LOGIN_PATH);
      return;
    }
    // The cookie could not be cleared: say so, and stay -- nobody is signed out by a swallowed error.
    leaving.current = false;
    const why = sc.snapshot().signOutError;
    toast((why && LOGIN.signOutErrors[why]) || LOGIN.signOutErrors.failed);
  }, [sc, gateway, api, workspace]);

  // What the screens that read `session` know of it (the gate's fatal panel, the login route).
  const state = snap.state;
  const session: SessionView | null =
    state === "unknown"
      ? null
      : state === "signed_out"
        ? { state: "signed-out" }
        : state === "failed"
          ? { state: "error", error: snap.error, denied: snap.denied }
          : {
              state: "signed-in",
              me: snap.me,
              expired: state === "expired",
              signingOut: state === "signing_out",
            };

  const value = useMemo<AppValue>(
    () => ({
      api,
      host,
      settings,
      config,
      workspace,
      session,
      // Known once the person's own settings are in too: what the app opens first depends on them.
      me: login && settings !== null ? snap.me : null,
      // A route's content stays hidden until the session is known to be live.
      authReady: paused || (state !== "unknown" && state !== "signed_out"),
      expired: state === "expired",
      // Some call or live connection came back 401: the sign-in has ended (the screen stays).
      signedOut: () => sc.unauthorized(),
      // Before something long (a recording, a big upload): is the sign-in still good? false once it ended.
      ensureSession: (opts) => sc.ensure(opts),
      // Remember without starting over (the board, its last channel, notifications).
      async remember(next) {
        await persist(next);
      },
      signOut,
      retry() {
        sc.retry();
        setConfig(null);
        setBoot((n) => n + 1);
      },
      // An address of the app is relative to the gateway it is in (`/boards/ops` inside `/g/beta`); `go` is
      // one of the whole app (another gateway's board, home), the same on every screen.
      gateway: gateway || null,
      navigate: (to: string, opts?: NavigateOptions) =>
        browserNavigate(`${gatewayBase(gateway)}${to}`, opts),
      go: (to: string, opts?: NavigateOptions) => browserNavigate(to, opts),
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [
      api,
      host,
      settings,
      config,
      workspace,
      state,
      snap.me,
      snap.error,
      snap.denied,
      login,
      paused,
      persist,
      signOut,
      sc,
      gateway,
    ],
  );

  return (
    <Ctx.Provider value={value}>
      {children}
      {state === "expired" && !paused ? <Expired gateway={gateway} /> : null}
    </Ctx.Provider>
  );
}

export function useApp() {
  const v = useContext(Ctx);
  if (!v) throw new Error("useApp outside AppProvider");
  return v;
}
