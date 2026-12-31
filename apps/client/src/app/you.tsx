// src/app/you.tsx -- You: the lines that open your connectors, your automations and your agent, then the few choices that are
// this device's: notifications, appearance, the space that is open. The guide and signing out close it. A choice says
// something only where the person has to do something about it.

import type { ReactNode } from "react";
import { Monitor, Moon, Sun, type LucideIcon } from "lucide-react";

import { Button, Label, Segmented, Switch } from "@clankerlabs/common/ui";
import {
  RUNS,
  CONNECT,
  DOCS_URL,
  LOGIN,
  SETTINGS,
  TABS,
  YOURS,
} from "@/copy/index.ts";
import { ownAppOf, rowsOf } from "@/connectors/connect.ts";
import {
  notifyState,
  quietChoices,
  type NotifyState,
} from "@/device/notify-state.ts";
import { YOU, youPath } from "@/app/places.ts";
import { BoardMenu } from "@/team/board-menu.tsx";
import { useChat } from "@/chat/chat-provider.tsx";
import { Who } from "@/chat/identity.tsx";
import { useOffered } from "@/composer/run-workflow-view.tsx";
import { useApp } from "./app-context.tsx";
import { Connections } from "../connectors/connections.tsx";
import { GatewaysCard } from "../team/gateways.tsx";
import {
  enableNotifications,
  mustInstall,
  notificationPermission,
} from "./hooks.ts";
import { LinkRow, Page, Screen } from "./screen.tsx";
import { setQuiet, useQuiet } from "../device/quiet.ts";
import { useRead } from "./use-read.ts";
import { useSubmit } from "./use-submit.ts";
import {
  APPEARANCE_MODES,
  useAppearance,
  type Appearance,
} from "../device/theme.ts";

const MODE_ICON: Record<Appearance, LucideIcon> = {
  system: Monitor,
  dark: Moon,
  light: Sun,
};
/** What keeps notifications from being turned on here. */
const NOTIFY_STOP: Partial<Record<NotifyState, string>> = {
  install: SETTINGS.notificationsInstall,
  unsupported: SETTINGS.notificationsNone,
  blocked: SETTINGS.notificationsBlocked,
};

/** Connectors, and which are connected. A team that has none has no line. */
function ConnectorsRow() {
  const { api, navigate } = useApp();
  const read = useRead(async () => {
    const rows = await api.connections();
    const name = ownAppOf(rows);
    const apps = name ? (await api.integration(name)).apps : [];
    return {
      any: rowsOf(rows).length > 0,
      names: apps
        .filter((a) => a.needs.length && a.needs.every((n) => n.connected))
        .map((a) => a.name),
    };
  }, [api]);
  if (read.data && !read.data.any) return null;
  return (
    <LinkRow
      title={CONNECT.title}
      sub={read.data?.names.join(", ")}
      onOpen={() => navigate(youPath("connectors"))}
      testID="you-connectors"
    />
  );
}

function Choice({ children }: { children: ReactNode }) {
  return (
    <div className="flex min-h-14 items-center justify-between gap-4 px-4 py-2 text-sm">
      {children}
    </div>
  );
}

/** No alert on any device for a while: two times to pick from, then until when it is, and the way to end it. */
function Quiet({ on }: { on: boolean }) {
  const { api, workspace, gateway } = useApp();
  const until = useQuiet();
  const sent = useSubmit();
  // The app's own gateway keeps it: another team's alerts come from that team's own app.
  if (gateway || (until === null && !on)) return null;
  const set = (next: number | null) =>
    sent.run(() => setQuiet(api, workspace, next));
  return (
    <div
      className="flex flex-col gap-1 px-4 pb-2"
      data-testid="quiet"
      data-quiet={until !== null}
    >
      <div className="flex flex-wrap items-center gap-2">
        {until === null ? (
          quietChoices(new Date()).map((c) => (
            <Button
              key={c.name}
              size="sm"
              variant="outline"
              disabled={sent.busy}
              onClick={() => set(c.until)}
              data-testid={`quiet-${c.name}`}
            >
              {SETTINGS.quiet[c.name]}
            </Button>
          ))
        ) : (
          <>
            <span className="text-sm" data-testid="quiet-until">
              {SETTINGS.quietUntil(
                new Date(until).toLocaleString([], {
                  weekday: "long",
                  hour: "numeric",
                  minute: "2-digit",
                }),
              )}
            </span>
            <Button
              size="sm"
              variant="outline"
              disabled={sent.busy}
              onClick={() => set(null)}
              data-testid="quiet-end"
            >
              {SETTINGS.quietEnd}
            </Button>
          </>
        )}
      </div>
      {sent.error !== null ? (
        <p className="text-xs text-destructive">{SETTINGS.quietFailed}</p>
      ) : null}
    </div>
  );
}

export function You() {
  const { api, settings, remember, me, signOut, navigate } = useApp();
  const { agentsHere, sidebar } = useChat();
  const notify = notifyState(
    settings && settings.notifications,
    notificationPermission(),
    mustInstall(),
  );
  const stop = NOTIFY_STOP[notify];
  const [mode, setMode] = useAppearance();
  const offered = useOffered(api);
  return (
    <Screen title={TABS.you} back={null} testID="you">
      <Page narrow flush>
        {me ? (
          <div className="flex items-center gap-3 px-4" data-testid="account">
            <Who id={me.login} size="size-12" />
            <span
              className="min-w-0 truncate text-base font-semibold"
              data-testid="account-login"
            >
              {me.login}
            </span>
          </div>
        ) : null}
        <div className="flex flex-col">
          {me ? <ConnectorsRow /> : null}
          {offered || (agentsHere && sidebar.myAgents.length) ? (
            <LinkRow
              title={RUNS.title}
              onOpen={() => navigate(youPath("automations"))}
              testID="you-automations"
            />
          ) : null}
          {agentsHere && sidebar.myAgents.length ? (
            <LinkRow
              title={sidebar.myAgents.length > 1 ? YOURS.agents : YOURS.agent}
              onOpen={() => navigate(youPath("agent"))}
              testID="you-agent"
            />
          ) : null}
        </div>
        <div className="flex flex-col">
          <Choice>
            <Label
              htmlFor="notifications"
              className="flex-1 flex-col items-start gap-1 text-sm font-normal"
            >
              {SETTINGS.notifications}
              {stop ? (
                <span
                  className="text-xs text-muted-foreground"
                  data-testid="notifications-hint"
                >
                  {stop}
                </span>
              ) : null}
            </Label>
            <Switch
              id="notifications"
              data-testid="notifications"
              data-notify={notify}
              checked={notify === "on"}
              disabled={!!stop}
              onCheckedChange={(on) =>
                on
                  ? enableNotifications(remember)
                  : remember({ notifications: "off" })
              }
            />
          </Choice>
          <Quiet on={notify === "on"} />
          <Choice>
            <span>{SETTINGS.appearance}</span>
            <Segmented
              label={SETTINGS.appearance}
              testID="appearance"
              value={mode}
              onChange={setMode}
              options={APPEARANCE_MODES.map((m) => ({
                value: m,
                label: SETTINGS.appearanceModes[m],
                icon: MODE_ICON[m],
              }))}
            />
          </Choice>
          <Choice>
            <span>{YOURS.spaceName}</span>
            <BoardMenu />
          </Choice>
        </div>
        <GatewaysCard />
        <div className="flex flex-col items-start px-4">
          {DOCS_URL ? (
            <a
              href={DOCS_URL}
              target="_blank"
              rel="noopener noreferrer"
              className="tap-row flex items-center text-sm text-body hover:text-foreground"
              data-testid="guide"
            >
              {SETTINGS.guide}
            </a>
          ) : null}
          {me ? (
            <button
              type="button"
              className="tap-row text-sm text-body hover:text-foreground"
              data-testid="sign-out"
              onClick={() => signOut()}
            >
              {LOGIN.signOut}
            </button>
          ) : null}
        </div>
      </Page>
    </Screen>
  );
}

export function ConnectorsPage() {
  return (
    <Screen deep title={CONNECT.title} back={YOU} testID="connectors-page">
      <Page narrow>
        <Connections />
      </Page>
    </Screen>
  );
}
