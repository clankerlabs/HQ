// src/connectors/account-page.tsx -- connecting one account, from Connect to done, on ONE page at an address of its own: where
// Connect goes, what an agent's link opens, and where every service sends the person back to. What it shows is one step
// (src/connectors/connecting.ts), and each step has one thing to do and a way out. A press on Connect passes through it to the
// service without a second one, wherever there is nothing to decide or to know first.

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { ExternalLink } from "lucide-react";
import { useSearch } from "wouter";

import { Button, Segmented } from "@clankerlabs/common/ui";
import type { AccountConnection, AccountMethod } from "@/api/answers.ts";
import {
  goesOn,
  keptOf,
  stepOf,
  stopOf,
  type Kept,
  type Step,
  type Stop,
} from "@/connectors/connecting.ts";
import { CONNECTORS } from "@/copy/index.ts";
import { managePath, youPath } from "@/app/places.ts";
import { AskManager } from "./ask-manager.tsx";
import { KeyForm, SignIn } from "./account-form.tsx";
import { useApp } from "../app/app-context.tsx";
import { Problem } from "../app/confirmed.tsx";
import {
  remember,
  startAll,
  tabStorage,
  useConnect,
} from "./connecting-store.ts";
import { messageOf } from "@/api/failure.ts";
import { Page, Screen } from "../app/screen.tsx";
import { Projects, TeamSetup } from "./team-app.tsx";
import { useAsk } from "../chat/use-ask.ts";
import { useRead } from "../app/use-read.ts";
import { useSubmit } from "../app/use-submit.ts";

const ASK_EVERY_MS = 3000;

/** The connection, and what is there to know of the connector it is for. */
interface At {
  connection: AccountConnection;
  /** One account everyone uses; null when the integration did not say. */
  shared: boolean | null;
  managers: readonly string[];
  /** Its connectors are the ones my agents get by themselves, as far as I let them (agents-may.tsx). */
  hosted: boolean;
  /** The connector's own page, where one that works by itself is turned on; null when it has none here. */
  page: string | null;
}

/** What is said of the last try, over the step it was made at. */
function stopWords(stop: Stop, step: Step, app: string): string {
  if (stop === "requested") return CONNECTORS.projectsRequested;
  if (stop === "cancelled") return CONNECTORS.cancelled(app);
  if (stop === "failed") return CONNECTORS.failed(app);
  return step.at === "setup"
    ? CONNECTORS.setupUnfinished(app)
    : step.at === "projects"
      ? CONNECTORS.projectsUnfinished
      : CONNECTORS.unfinished(app);
}

/** At a page of the integration's own: asked every few seconds whether the person has finished there. */
function Elsewhere({
  integration,
  connection,
  app,
  url,
  onOver,
}: {
  integration: string;
  connection: string;
  app: string;
  url: string;
  onOver: () => void;
}) {
  const { api } = useApp();
  useEffect(() => {
    let out = false;
    const ask = async () => {
      if (out || document.visibilityState !== "visible") return;
      out = true;
      // No answer changes nothing: it is asked again.
      const now = await api
        .accountConnection(integration, connection)
        .catch(() => null);
      out = false;
      if (now && now.status !== "pending") onOver();
    };
    const timer = setInterval(ask, ASK_EVERY_MS);
    document.addEventListener("visibilitychange", ask);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", ask);
    };
  }, [api, connection, integration, onOver]);
  return (
    <>
      <Button asChild className="self-start">
        <a
          href={url}
          target="_blank"
          rel="noopener noreferrer"
          data-testid="account-page"
        >
          {CONNECTORS.openPage(app)}
          <ExternalLink />
        </a>
      </Button>
      <p className="text-xs text-subtle-foreground">{CONNECTORS.waiting}</p>
    </>
  );
}

/** What my agents may use, where they are held to some and this one is not among them: they get it with a tap. */
function AgentsHave({ app }: { app: string }) {
  const { api } = useApp();
  const read = useRead(() => api.agentsApps(), [api]);
  const letting = useSubmit();
  const held = read.data;
  if (held === null) return null;
  if (!held.limited || held.apps.some((a) => a.id === app && a.on))
    return (
      <p className="text-sm text-body" data-testid="account-agents">
        {CONNECTORS.doneAgents}
      </p>
    );
  const give = () =>
    letting.run(async () => {
      await api.holdAgents([
        ...held.apps.filter((a) => a.on).map((a) => a.id),
        app,
      ]);
      read.again();
    });
  return (
    <div className="flex flex-col items-start gap-3">
      <p className="text-sm text-body" data-testid="account-agents">
        {CONNECTORS.doneNotYet}
      </p>
      <Problem text={letting.error} testID="account-agents-problem" />
      <Button
        variant="outline"
        disabled={letting.busy}
        onClick={give}
        data-testid="account-let"
      >
        {CONNECTORS.letThem}
      </Button>
    </div>
  );
}

function Done({
  at,
  account,
  back,
  onLeave,
}: {
  at: At;
  account: string;
  back: string | undefined;
  onLeave: () => void;
}) {
  const { app, target } = at.connection;
  const { ask, available } = useAsk();
  // Back to the agent that asked, which is told so there (src/connectors/connect-ask.tsx).
  const leave = () => {
    if (back) remember(at.connection.id, { go: "agent" });
    onLeave();
  };
  return (
    <div className="flex flex-col gap-4">
      <p
        className="text-sm font-medium"
        role="status"
        data-testid="account-connected"
      >
        {CONNECTORS.done(app, account)}
      </p>
      {!at.hosted ? (
        <p className="text-sm text-body" data-testid="account-agents">
          {CONNECTORS.doneAgents}
        </p>
      ) : target ? (
        <AgentsHave app={target.app} />
      ) : null}
      <span className="flex flex-wrap gap-2">
        {available && !back ? (
          <Button
            onClick={() => ask(CONNECTORS.tryItMessage(app))}
            data-testid="account-try"
          >
            {CONNECTORS.tryIt}
          </Button>
        ) : null}
        <Button
          variant={available && !back ? "outline" : "default"}
          onClick={leave}
          data-testid="account-leave"
        >
          {back ? CONNECTORS.goOnHere : CONNECTORS.toList}
        </Button>
      </span>
    </div>
  );
}

function Steps({
  integration,
  at,
  kept,
  ended,
  back,
  onLeave,
  onChanged,
}: {
  integration: string;
  at: At;
  kept: Kept;
  ended: string | null;
  back: string | undefined;
  onLeave: () => void;
  onChanged: () => void;
}) {
  const { connection: c } = at;
  const methods = c.methods ?? [];
  const signIns = methods.filter((m) => m.kind === "sign-in");
  const keys = methods.filter((m) => m.kind === "fields");
  // How the person goes, where the service offers more than one way: signing in, unless they ask for the other.
  const [typing, setTyping] = useState(false);
  const [way, setWay] = useState("");
  const again = useConnect(integration);
  const offered: AccountMethod[] = typing || !signIns.length ? keys : signIns;
  const method = offered.find((m) => m.id === way) ?? offered[0];
  const step = stepOf(c, method);
  const on = goesOn(step, kept, { shared: at.shared, ways: signIns.length });
  const stop = stopOf(step, kept, ended);
  const common = { name: integration, connection: c, onChanged };
  const note =
    at.shared === null ? null : (
      <p className="text-sm text-body" data-testid="account-whose">
        {kept.start
          ? CONNECTORS.startsNote
          : at.shared
            ? CONNECTORS.sharedNote
            : CONNECTORS.ownNote}
      </p>
    );
  const body: Record<Step["at"], () => ReactNode> = {
    setup: () =>
      step.at === "setup" ? (
        <TeamSetup {...common} method={step.method} setup={step.setup} />
      ) : null,
    projects: () =>
      step.at === "projects" ? (
        <Projects {...common} install={step.install} goesOn={on} />
      ) : null,
    ask: () => (
      <>
        <p className="text-sm" data-testid="account-ask">
          {CONNECTORS.notSetUp(c.app)}
        </p>
        <AskManager managers={at.managers} app={c.app} />
      </>
    ),
    "sign-in": () =>
      step.at === "sign-in" ? (
        <>
          <p className="text-sm">{CONNECTORS.signInBody(c.app)}</p>
          {note}
          <SignIn
            {...common}
            method={step.method}
            label={stop ? CONNECTORS.tryAgain : CONNECTORS.connect}
            goesOn={on}
          />
        </>
      ) : null,
    key: () =>
      step.at === "key" ? (
        <>
          {note}
          <KeyForm key={step.method.id} {...common} method={step.method} />
        </>
      ) : null,
    page: () =>
      step.at === "page" ? (
        <>
          {note}
          <Elsewhere
            integration={integration}
            connection={c.id}
            app={c.app}
            url={step.url}
            onOver={onChanged}
          />
        </>
      ) : null,
    connected: () =>
      step.at === "connected" ? (
        <Done at={at} account={step.account} back={back} onLeave={onLeave} />
      ) : null,
    expired: () => (
      <>
        <p className="text-sm" role="alert" data-testid="account-expired">
          {CONNECTORS.expired}
        </p>
        <Problem text={again.error} testID="account-problem" />
        {c.target ? (
          <Button
            className="self-start"
            disabled={again.busy}
            onClick={() =>
              c.target &&
              again.connect(c.target.app, c.target.requirement, {
                back,
                start: kept.start,
                replace: true,
              })
            }
            data-testid="account-start"
          >
            {CONNECTORS.tryAgain}
          </Button>
        ) : null}
      </>
    ),
  };
  return (
    <div
      className="flex flex-col gap-4"
      data-testid="account-step"
      data-step={step.at}
    >
      {stop ? (
        <p
          className="border-l-2 border-warning py-1 pl-3 text-sm text-warning"
          role="status"
          data-testid="account-stop"
          data-stop={stop}
        >
          {stopWords(stop, step, c.app)}
        </p>
      ) : null}
      {offered.length > 1 &&
      step.at !== "connected" &&
      step.at !== "expired" ? (
        <Segmented
          label={CONNECTORS.ways}
          testID="account-way"
          value={method?.id ?? ""}
          onChange={setWay}
          options={offered.map((m) => ({
            value: m.id,
            label: m.kind === "fields" ? m.label : m.id,
          }))}
        />
      ) : null}
      {body[step.at]()}
      {signIns.length && keys.length && c.status === "pending" ? (
        <button
          type="button"
          className="link-action self-start"
          onClick={() => setTyping((t) => !t)}
          data-testid="account-other-way"
        >
          {typing ? CONNECTORS.signInInstead : CONNECTORS.typeInstead}
        </button>
      ) : null}
      {step.at === "connected" ? null : (
        <Button
          variant="ghost"
          className="self-start"
          onClick={onLeave}
          data-testid="account-not-now"
        >
          {back ? CONNECTORS.toChat : CONNECTORS.notNow}
        </Button>
      )}
    </div>
  );
}

/** `/account/<integration>/<connection>`. `?ended=cancelled|failed`: how the sign-in it came back from went (account-return.tsx). */
export function AccountPage({
  integration,
  connection,
}: {
  integration: string;
  connection: string;
}) {
  const { api, navigate } = useApp();
  const ended = new URLSearchParams(useSearch()).get("ended");
  const [shown, setShown] = useState(0);
  const read = useRead(async (): Promise<At> => {
    const [c, there] = await Promise.all([
      api.accountConnection(integration, connection),
      api.integration(integration),
    ]);
    const need = there.apps
      .find((a) => a.id === c.target?.app)
      ?.needs.find((n) => n.requirement === c.target?.requirement);
    // An app that works with the team's account at a service need not be named after it: what is signed in to is the service.
    const service = need?.shared
      ? c.methods?.find((m) => m.kind === "sign-in")?.label
      : undefined;
    return {
      connection: { ...c, app: service ?? c.app },
      shared: need ? need.shared : null,
      managers: there.managers ?? [],
      hosted: there.managers !== undefined,
      page:
        there.manages && c.target
          ? managePath(integration, `apps/${c.target.app}`)
          : null,
    };
  }, [api, integration, connection, shown]);
  // Back from the service with the browser's own arrow: the page as it was left is not where things are now.
  useEffect(() => {
    const back = (e: PageTransitionEvent) => {
      if (e.persisted) setShown((n) => n + 1);
    };
    globalThis.addEventListener("pageshow", back);
    return () => globalThis.removeEventListener("pageshow", back);
  }, []);
  const at = read.data;
  const kept = keptOf(tabStorage(), connection);
  const { back } = kept;
  const leave = useCallback(
    () => navigate(back ?? youPath("connectors")),
    [back, navigate],
  );
  // An account of the team's is there for what the app does by itself, which its page shows and turns on.
  const on =
    at?.shared && !back && at.connection.status === "completed"
      ? at.page
      : null;
  const app = at?.connection.target?.app;
  const { start } = kept;
  const gone = useRef(false);
  useEffect(() => {
    if (!on || !app || gone.current) return;
    gone.current = true;
    const go = async () => {
      if (start) {
        remember(connection, { start: undefined });
        // What could not be turned on stands there as off, with its switch.
        await startAll(api, integration, app).catch(() => null);
      }
      navigate(on, { replace: true });
    };
    void go();
  }, [api, app, connection, integration, navigate, on, start]);
  return (
    <Screen
      title={
        at ? CONNECTORS.connectApp(at.connection.app) : CONNECTORS.accountTitle
      }
      back={back ?? youPath("connectors")}
      deep
      testID="account-screen"
    >
      <Page narrow>
        {on ? null : at ? (
          <Steps
            key={`${shown}/${at.connection.status}`}
            integration={integration}
            at={at}
            kept={kept}
            ended={ended}
            back={back}
            onLeave={leave}
            onChanged={read.again}
          />
        ) : read.error ? (
          <div className="flex flex-col items-start gap-4">
            <Problem
              text={messageOf(read.error)}
              testID="account-page-problem"
            />
            <span className="flex flex-wrap gap-2">
              <Button onClick={read.again} data-testid="account-again">
                {CONNECTORS.tryAgain}
              </Button>
              <Button
                variant="ghost"
                onClick={leave}
                data-testid="account-not-now"
              >
                {back ? CONNECTORS.toChat : CONNECTORS.toList}
              </Button>
            </span>
          </div>
        ) : (
          <p className="text-sm text-subtle-foreground" role="status">
            {CONNECTORS.opening}
          </p>
        )}
      </Page>
    </Screen>
  );
}
