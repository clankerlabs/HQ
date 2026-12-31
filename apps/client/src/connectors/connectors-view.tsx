// src/connectors/connectors-view.tsx -- the connectors of an integration, in Settings: one line for each, which says how it is and has
// the one thing to do about it (src/connectors/connectors.ts names the states). A manager sees the ones most teams start with too:
// Connect there adds it to the team and goes straight on to its account. Everything shown is read from the integration
// (gateway's src/integrations.js); nothing is kept here. Connecting happens on a page of its own (account-page.tsx).

import { useEffect, useState, type FormEvent } from "react";
import { ChevronRight } from "lucide-react";

import { Button, Input, Label } from "@clankerlabs/common/ui";
import type {
  CatalogEntry,
  Integration,
  IntegrationApp,
} from "@/api/answers.ts";
import { ResponsiveSheet } from "@/app/responsive-sheet.tsx";
import { entryOf, lineOf, startersOf, oneOf } from "@/connectors/connectors.ts";
import { CHAT, CONNECTORS, docsPage } from "@/copy/index.ts";
import { managePath, youPath } from "@/app/places.ts";
import { AccountsOf } from "./accounts-of.tsx";
import { useApp } from "../app/app-context.tsx";
import { AskManager } from "./ask-manager.tsx";
import { Confirmed, Problem } from "../app/confirmed.tsx";
import { useConnect } from "./connecting-store.ts";
import { messageOf } from "@/api/failure.ts";
import { useRead } from "../app/use-read.ts";
import { useSubmit } from "../app/use-submit.ts";

const TYPING_MS = 300;

/** Adds an entry of the catalog to the team. */
const adds =
  (
    { api, workspace }: Pick<ReturnType<typeof useApp>, "api" | "workspace">,
    name: string,
  ) =>
  (entry: CatalogEntry) =>
    entry.url
      ? api.addServer(name, { name: entry.name, url: entry.url })
      : api.addApp(name, entry, workspace);

/** A server that is not in the catalog, by its address. */
function ByAddress({
  name,
  onAdded,
}: {
  name: string;
  onAdded: (app: IntegrationApp) => void;
}) {
  const { api } = useApp();
  const [title, setTitle] = useState("");
  const [url, setUrl] = useState("");
  const adding = useSubmit();
  const submit = (e: FormEvent) => {
    e.preventDefault();
    void adding.run(async () =>
      onAdded(
        await api.addServer(name, { name: title.trim(), url: url.trim() }),
      ),
    );
  };
  return (
    <form
      onSubmit={submit}
      className="flex flex-col gap-4 border-t border-border pt-4"
      data-testid="server-form"
    >
      <p className="text-sm text-body">{CONNECTORS.byAddressBody}</p>
      <div className="flex flex-col gap-1.5">
        <Label htmlFor="server-name">{CONNECTORS.serverName}</Label>
        <Input
          id="server-name"
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          autoComplete="off"
          data-testid="server-name"
        />
      </div>
      <div className="flex flex-col gap-1.5">
        <Label htmlFor="server-url">{CONNECTORS.serverUrl}</Label>
        <Input
          id="server-url"
          type="url"
          inputMode="url"
          placeholder="https://"
          value={url}
          onChange={(e) => setUrl(e.target.value)}
          autoComplete="off"
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          data-testid="server-url"
        />
      </div>
      <Problem text={adding.error} testID="server-problem" />
      <Button
        type="submit"
        className="self-start"
        disabled={adding.busy || !title.trim() || !url.trim()}
        data-testid="server-add"
      >
        {adding.busy ? CONNECTORS.adding : CONNECTORS.addServer}
      </Button>
    </form>
  );
}

/** The catalog, searched as the person types. */
function Catalog({
  name,
  manages,
  first,
  onAdded,
}: {
  name: string;
  manages: boolean;
  first: string;
  onAdded: (app: IntegrationApp) => void;
}) {
  const { api, workspace } = useApp();
  const [typed, setTyped] = useState(first);
  const [search, setSearch] = useState(first.trim());
  useEffect(() => {
    const t = setTimeout(() => setSearch(typed.trim()), TYPING_MS);
    return () => clearTimeout(t);
  }, [typed]);
  const found = useRead(
    async () => (await api.catalog(name, search)).entries,
    [api, name],
    [search],
  );
  const [byAddress, setByAddress] = useState(false);
  const adding = useSubmit();
  const add = (entry: CatalogEntry) =>
    adding.run(async () =>
      onAdded(await adds({ api, workspace }, name)(entry)),
    );
  return (
    <div className="flex min-h-0 flex-col gap-3">
      <div className="flex flex-col gap-1.5">
        <Label htmlFor="app-search">{CONNECTORS.search}</Label>
        <Input
          id="app-search"
          type="search"
          data-testid="app-search"
          value={typed}
          onChange={(e) => setTyped(e.target.value)}
          autoComplete="off"
          autoFocus={!first}
        />
      </div>
      <Problem text={adding.error} testID="app-add-problem" />
      {found.state === "failed" || found.state === "missing" ? (
        <Problem text={messageOf(found.error)} testID="app-search-problem" />
      ) : found.data === null ? (
        <p className="text-sm text-subtle-foreground">{CHAT.loading}</p>
      ) : !found.data.length ? (
        <p className="text-sm text-subtle-foreground" data-testid="app-none">
          {CONNECTORS.noMatch}
        </p>
      ) : (
        <ul className="flex max-h-[50vh] flex-col overflow-y-auto">
          {found.data.map((entry) => (
            <li
              key={entry.id}
              className="border-t border-border first:border-t-0"
            >
              <button
                type="button"
                disabled={adding.busy}
                onClick={() => add(entry)}
                className="flex min-h-11 w-full flex-col justify-center gap-0.5 py-2 text-left hover:bg-accent disabled:opacity-60"
                data-testid={`app-pick-${entry.id}`}
              >
                <span className="flex w-full items-baseline justify-between gap-3">
                  <span className="min-w-0 text-sm font-medium break-words">
                    {entry.name}
                  </span>
                  {entry.way === "token" || entry.way === "none" ? (
                    <span className="shrink-0 text-xs text-subtle-foreground">
                      {CONNECTORS.way[entry.way]}
                    </span>
                  ) : null}
                </span>
                {entry.description ? (
                  <span className="text-xs text-subtle-foreground">
                    {entry.description}
                  </span>
                ) : null}
              </button>
            </li>
          ))}
        </ul>
      )}
      {!manages ? null : byAddress ? (
        <ByAddress name={name} onAdded={onAdded} />
      ) : (
        <button
          type="button"
          className="link-action self-start"
          onClick={() => setByAddress(true)}
          data-testid="app-by-address"
        >
          {CONNECTORS.byAddress}
        </button>
      )}
    </div>
  );
}

const ROW =
  "flex min-h-11 flex-col justify-center gap-2 border-t border-border py-3 first:border-t-0 first:pt-0 last:pb-0";

/** A connector the team has. */
function Connector({
  name,
  at,
  app,
  onChanged,
}: {
  name: string;
  at: Integration;
  app: IntegrationApp;
  onChanged: () => void;
}) {
  const { api, navigate } = useApp();
  const connecting = useConnect(name);
  const line = lineOf(app, at.canManage);
  const said = {
    connect: CONNECTORS.waits,
    ask: CONNECTORS.notSetUpYet,
    connected:
      line.is === "connected" && line.as
        ? CONNECTORS.connectedAs(line.as)
        : CONNECTORS.connected,
    ready: CONNECTORS.ready,
  }[line.is];
  const about = (
    <span className="flex min-w-0 flex-1 flex-col gap-0.5 text-left">
      <span className="text-sm font-medium break-words">{app.name}</span>
      <span
        className="text-xs break-words text-subtle-foreground"
        data-testid={`connector-said-${app.id}`}
      >
        {said}
      </span>
    </span>
  );
  return (
    <li className={ROW} data-testid={`connector-${app.id}`} data-is={line.is}>
      <div className="flex items-center gap-3">
        {at.manages && line.is !== "ask" ? (
          <button
            type="button"
            className="flex min-h-11 min-w-0 flex-1 items-center gap-3"
            aria-label={CONNECTORS.details(app.name)}
            onClick={() => navigate(managePath(name, `apps/${app.id}`))}
            data-testid={`connector-open-${app.id}`}
          >
            {about}
            {line.is === "connect" ? null : (
              <ChevronRight className="size-4 shrink-0 text-subtle-foreground" />
            )}
          </button>
        ) : (
          about
        )}
        {line.is === "connect" ? (
          <Button
            size="sm"
            disabled={connecting.busy}
            onClick={() =>
              connecting.connect(app.id, line.need.requirement, {
                start: app.starts,
              })
            }
            data-testid={`connector-connect-${app.id}`}
          >
            {connecting.busy ? CONNECTORS.opening : CONNECTORS.connect}
          </Button>
        ) : line.is === "ask" ? (
          <AskManager small managers={at.managers ?? []} app={app.name} />
        ) : null}
      </div>
      <Problem text={connecting.error} testID={`connector-problem-${app.id}`} />
      {/* Where an integration's connectors have no page here, what there is to do with one is on its line. */}
      {at.manages ? null : (
        <AccountsOf
          name={name}
          app={app}
          canManage={at.canManage}
          onChanged={onChanged}
        />
      )}
      {at.canManage && !at.manages ? (
        <Confirmed
          variant="ghost"
          label={CONNECTORS.remove(app.name)}
          body={CONNECTORS.removeBody(app.name)}
          testID={`connector-remove-${app.id}`}
          onConfirm={async () => {
            await api.removeApp(name, app.id);
            onChanged();
          }}
        />
      ) : null}
    </li>
  );
}

/** One most teams start with, which this team does not have yet. */
function Starter({
  name,
  starter,
  at,
  onAdded,
  onChoose,
}: {
  name: string;
  starter: string;
  at: Integration;
  onAdded: (app: IntegrationApp) => Promise<unknown>;
  onChoose: () => void;
}) {
  const { api, workspace } = useApp();
  const adding = useSubmit();
  const slug = starter.toLowerCase();
  const connect = () =>
    adding.run(async () => {
      const entry = entryOf(
        (await api.catalog(name, starter)).entries,
        starter,
      );
      // More than one goes by that name, or none does: the person chooses.
      if (!entry) return onChoose();
      return onAdded(await adds({ api, workspace }, name)(entry));
    });
  return (
    <li className={ROW} data-testid={`starter-${slug}`}>
      <div className="flex items-center gap-3">
        <span className="min-w-0 flex-1 text-sm font-medium">{starter}</span>
        {at.canManage ? (
          <Button
            size="sm"
            disabled={adding.busy}
            onClick={connect}
            data-testid={`starter-connect-${slug}`}
          >
            {adding.busy ? CONNECTORS.opening : CONNECTORS.connect}
          </Button>
        ) : (
          <AskManager small managers={at.managers ?? []} app={starter} />
        )}
      </div>
      <Problem text={adding.error} testID={`starter-problem-${slug}`} />
    </li>
  );
}

/** One connector by itself, whether the team has it yet or not: its line, with what there is to do about it. */
export function OneConnector({
  name,
  at,
  only,
  onChanged,
}: {
  name: string;
  at: Integration;
  only: string;
  onChanged: () => void;
}) {
  const { navigate } = useApp();
  const connecting = useConnect(name);
  const app = oneOf(at.apps, only);
  const added = async (made: IntegrationApp) => {
    const need = made.needs.find((n) => !n.connected);
    if (need) await connecting.connect(made.id, need.requirement);
    else onChanged();
  };
  return (
    <>
      <ul className="flex flex-col">
        {app ? (
          <Connector name={name} at={at} app={app} onChanged={onChanged} />
        ) : (
          <Starter
            name={name}
            starter={only}
            at={at}
            onAdded={added}
            onChoose={() => navigate(youPath("connectors"))}
          />
        )}
      </ul>
      <Problem text={connecting.error} testID="connector-start-problem" />
    </>
  );
}

/** Who can add one, for somebody who may not. */
const whoMay = (at: Integration): string =>
  at.managers === undefined
    ? CONNECTORS.noManagerThere
    : at.managers.length
      ? CONNECTORS.managers(at.managers)
      : CONNECTORS.noManager;

/** The connectors of the integration `name`; `hosted` when they are the team's own. */
export function Connectors({
  name,
  hosted = false,
}: {
  name: string;
  hosted?: boolean;
}) {
  const { api, navigate } = useApp();
  const read = useRead(() => api.integration(name), [api, name]);
  const connecting = useConnect(name);
  const [catalog, setCatalog] = useState<string | null>(null); // open, searched for this to begin with
  const at = read.data;
  // Added: on to the account it needs, or back to the list with it there.
  const added = async (app: IntegrationApp) => {
    setCatalog(null);
    const need = app.needs.find((n) => !n.connected);
    read.again();
    if (need)
      await connecting.connect(app.id, need.requirement, { start: app.starts });
  };
  if (at === null)
    return read.state === "failed" || read.state === "missing" ? (
      <Unshown again={read.again} />
    ) : (
      <p className="text-sm text-subtle-foreground" role="status">
        {CONNECTORS.loading}
      </p>
    );
  // One that needs no account is only a manager's concern, unless a person can put a schedule of their own on it here.
  const apps = at.apps.filter(
    (a) => at.canManage || at.manages || a.needs.length,
  );
  // Nobody may set one up: a list of what nobody can press is no list.
  const nobody = !at.canManage && at.managers?.length === 0;
  const starters =
    hosted && !nobody ? startersOf(CONNECTORS.starters, apps) : [];
  // Whoever there is to ask stands on a line already.
  const asking =
    !at.canManage &&
    (starters.length > 0 ||
      apps.some((a) => lineOf(a, at.canManage).is === "ask"));
  return (
    <div className="flex flex-col gap-4" data-testid={`connectors-${name}`}>
      {read.state === "stale" ? (
        <Problem
          text={messageOf(read.error)}
          testID={`connectors-problem-${name}`}
        />
      ) : null}
      {apps.length || starters.length ? (
        <ul className="flex flex-col">
          {apps.map((app) => (
            <Connector
              key={app.id}
              name={name}
              at={at}
              app={app}
              onChanged={read.again}
            />
          ))}
          {starters.map((s) => (
            <Starter
              key={s}
              name={name}
              starter={s}
              at={at}
              onAdded={added}
              onChoose={() => setCatalog(s)}
            />
          ))}
        </ul>
      ) : nobody ? null : (
        <p
          className="text-sm text-body"
          data-testid={`connectors-none-${name}`}
        >
          {CONNECTORS.none}
        </p>
      )}
      <Problem text={connecting.error} testID="connector-start-problem" />
      {at.canManage ? (
        <Button
          className="self-start"
          variant="outline"
          onClick={() => setCatalog("")}
          data-testid={`connectors-all-${name}`}
        >
          {CONNECTORS.add}
        </Button>
      ) : asking && at.managers?.length ? null : (
        <div className="flex flex-col items-start gap-1">
          <p
            className="text-xs text-subtle-foreground"
            data-testid={`connectors-managers-${name}`}
          >
            {whoMay(at)}
          </p>
          {nobody && docsPage("integrations") ? (
            <a
              href={docsPage("integrations")}
              target="_blank"
              rel="noopener noreferrer"
              className="link-action"
              data-testid="connectors-choose-manager"
            >
              {CONNECTORS.chooseManager}
            </a>
          ) : null}
        </div>
      )}
      {at.manages && apps.length ? (
        <div className="flex min-h-11 flex-wrap items-center gap-x-4">
          <button
            type="button"
            className="link-action"
            onClick={() => navigate(managePath(name, "activity"))}
            data-testid={`connectors-activity-${name}`}
          >
            {CONNECTORS.activity}
          </button>
          {at.canManage ? (
            <button
              type="button"
              className="link-action"
              onClick={() => navigate(managePath(name, "groups"))}
              data-testid={`connectors-groups-${name}`}
            >
              {CONNECTORS.groups}
            </button>
          ) : null}
        </div>
      ) : null}
      <ResponsiveSheet
        form
        open={catalog !== null}
        onOpenChange={(open) => (open ? null : setCatalog(null))}
        title={CONNECTORS.addTitle}
        description={CONNECTORS.addBody}
      >
        {catalog === null ? null : (
          <Catalog
            name={name}
            manages={at.manages}
            first={catalog}
            onAdded={added}
          />
        )}
      </ResponsiveSheet>
    </div>
  );
}

/** They could not be read. */
export function Unshown({ again }: { again: () => void }) {
  return (
    <div
      className="flex flex-col items-start gap-3"
      data-testid="connectors-unshown"
    >
      <p className="text-sm text-body" role="alert">
        {CONNECTORS.unread}
      </p>
      <Button
        variant="outline"
        size="sm"
        onClick={again}
        data-testid="connectors-again"
      >
        {CHAT.tryAgain}
      </Button>
    </div>
  );
}
