// src/app/IntegrationApps.tsx -- the apps of a connected integration, on its card in Settings: which
// account each uses, connecting and disconnecting one, and adding an app from its catalog. Everything
// shown is read from the integration (gateway's src/integrations.js); nothing is kept here.
//
// Connecting an account is a form here (src/app/AccountForm.tsx). An integration that has a page of its own for it
// opens that in a new tab from a link the person taps (a page opened by script is blocked on a phone), and the
// sheet follows along.

import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { ExternalLink, Plus, SlidersHorizontal } from 'lucide-react';

import { Button, Input, Label } from '@clankerlabs/common/ui';
import type { AccountNeed, CatalogEntry, Integration, IntegrationApp } from '@/api.ts';
import { ResponsiveSheet } from '@/components/ui/responsive-sheet.tsx';
import { APPS, CHAT } from '@/copy.ts';
import { managePath } from '@/places.ts';
import { AccountForm } from './AccountForm.tsx';
import { useApp } from './AppContext.tsx';
import { Confirmed, Problem } from './Confirmed.tsx';
import { messageOf } from './hooks.ts';
import { useAccountLink } from './useAccountLink.ts';
import { useRead } from './useRead.ts';
import { useSubmit } from './useSubmit.ts';

const TYPING_MS = 300;

/** An app, and the one thing it needs that the person is about to connect. */
interface Target {
  app: IntegrationApp;
  need: AccountNeed;
}

const missing = (app: IntegrationApp) => app.needs.find((n) => !n.connected);

/** Connecting one account, from the tap that opened this to done. */
function ConnectAccount({ name, target, onDone }: { name: string; target: Target; onDone: () => void }) {
  const { app, need } = target;
  const link = useAccountLink(name);
  const { state, start } = link;
  const begin = useCallback(() => void start(app.id, need.requirement), [start, app.id, need.requirement]);
  useEffect(begin, [begin]);
  if (state === 'connected')
    return (
      <div className="flex flex-col gap-4" data-testid="account-connected">
        <p className="text-sm" role="status">{APPS.done(app.name)}</p>
        <Button className="self-start" onClick={onDone} data-testid="account-done">{APPS.finish}</Button>
      </div>
    );
  return (
    <div className="flex flex-col gap-4" data-testid="account-connect">
      <p className="text-sm text-body">{need.shared ? APPS.sharedNote : APPS.ownNote}</p>
      {link.form ? (
        <AccountForm name={name} connection={link.form} onConnected={link.given} />
      ) : link.url ? (
        <>
          <Button asChild className="self-start">
            <a href={link.url} target="_blank" rel="noopener noreferrer" data-testid="account-page">
              {APPS.openPage(app.name)}
              <ExternalLink />
            </a>
          </Button>
          <p className="text-xs text-subtle-foreground" role="status">{APPS.waiting}</p>
        </>
      ) : state === 'expired' || state === 'failed' ? (
        <>
          <Problem text={state === 'expired' ? APPS.expired : link.error} testID="account-problem" />
          <Button className="self-start" onClick={begin} data-testid="account-start">{APPS.again}</Button>
        </>
      ) : (
        <p className="text-sm text-subtle-foreground" role="status">{APPS.opening}</p>
      )}
    </div>
  );
}

/** A server that is not in the catalog, by its address. */
function ByAddress({ name, onAdded }: { name: string; onAdded: (app: IntegrationApp) => void }) {
  const { api } = useApp();
  const [title, setTitle] = useState('');
  const [url, setUrl] = useState('');
  const adding = useSubmit();
  const submit = (e: FormEvent) => {
    e.preventDefault();
    void adding.run(async () => onAdded(await api.addServer(name, { name: title.trim(), url: url.trim() })));
  };
  return (
    <form onSubmit={submit} className="flex flex-col gap-4 border-t border-border pt-4" data-testid="server-form">
      <p className="text-sm text-body">{APPS.byAddressBody}</p>
      <div className="flex flex-col gap-1.5">
        <Label htmlFor="server-name">{APPS.serverName}</Label>
        <Input id="server-name" value={title} onChange={(e) => setTitle(e.target.value)} autoComplete="off" data-testid="server-name" />
      </div>
      <div className="flex flex-col gap-1.5">
        <Label htmlFor="server-url">{APPS.serverUrl}</Label>
        <Input id="server-url" type="url" inputMode="url" placeholder="https://" value={url} onChange={(e) => setUrl(e.target.value)} autoComplete="off" autoCapitalize="none" autoCorrect="off" spellCheck={false} data-testid="server-url" />
      </div>
      <Problem text={adding.error} testID="server-problem" />
      <Button type="submit" className="self-start" disabled={adding.busy || !title.trim() || !url.trim()} data-testid="server-add">{adding.busy ? APPS.adding : APPS.addServer}</Button>
    </form>
  );
}

/** The catalog, searched as the person types. */
function Catalog({ name, manages, onAdded }: { name: string; manages: boolean; onAdded: (app: IntegrationApp) => void }) {
  const { api } = useApp();
  const [typed, setTyped] = useState('');
  const [search, setSearch] = useState('');
  useEffect(() => {
    const t = setTimeout(() => setSearch(typed.trim()), TYPING_MS);
    return () => clearTimeout(t);
  }, [typed]);
  const found = useRead(async () => (await api.catalog(name, search)).entries, [api, name], [search]);
  const [byAddress, setByAddress] = useState(false);
  const adding = useSubmit();
  const add = (entry: CatalogEntry) => adding.run(async () => onAdded(entry.url ? await api.addServer(name, { name: entry.name, url: entry.url }) : await api.addApp(name, entry)));
  return (
    <div className="flex min-h-0 flex-col gap-3">
      <div className="flex flex-col gap-1.5">
        <Label htmlFor="app-search">{APPS.search}</Label>
        <Input id="app-search" type="search" data-testid="app-search" value={typed} onChange={(e) => setTyped(e.target.value)} autoComplete="off" autoFocus />
      </div>
      <Problem text={adding.error} testID="app-add-problem" />
      {found.state === 'failed' || found.state === 'missing' ? (
        <Problem text={messageOf(found.error)} testID="app-search-problem" />
      ) : found.data === null ? (
        <p className="text-sm text-subtle-foreground">{CHAT.loading}</p>
      ) : !found.data.length ? (
        <p className="text-sm text-subtle-foreground" data-testid="app-none">{APPS.noMatch}</p>
      ) : (
        <ul className="flex max-h-[50vh] flex-col overflow-y-auto">
          {found.data.map((entry) => (
            <li key={entry.id} className="border-t border-border first:border-t-0">
              <button type="button" disabled={adding.busy} onClick={() => add(entry)} className="flex min-h-11 w-full flex-col justify-center gap-0.5 py-2 text-left hover:bg-accent disabled:opacity-60" data-testid={`app-pick-${entry.id}`}>
                <span className="flex w-full items-baseline justify-between gap-3">
                  <span className="min-w-0 text-sm font-medium break-words">{entry.name}</span>
                  {entry.way ? <span className="shrink-0 text-xs text-subtle-foreground">{APPS.way[entry.way]}</span> : null}
                </span>
                {entry.description ? <span className="text-xs text-subtle-foreground">{entry.description}</span> : null}
              </button>
            </li>
          ))}
        </ul>
      )}
      {!manages ? null : byAddress ? <ByAddress name={name} onAdded={onAdded} /> : <button type="button" className="link-action self-start" onClick={() => setByAddress(true)} data-testid="app-by-address">{APPS.byAddress}</button>}
    </div>
  );
}

function App({ name, at, app, onConnect, onChanged }: { name: string; at: Integration; app: IntegrationApp; onConnect: (t: Target) => void; onChanged: () => void }) {
  const { api, navigate } = useApp();
  const shared = app.needs.some((n) => n.shared);
  const may = at.canManage || !shared;
  const need = missing(app);
  return (
    <li className="flex flex-col gap-2 border-t border-border py-3 first:border-t-0 first:pt-0 last:pb-0" data-testid={`app-${app.id}`}>
      <div className="flex items-center gap-3">
        <span className="min-w-0 flex-1 truncate text-sm font-medium">{app.name}</span>
        {need && may ? (
          <Button variant="outline" size="sm" onClick={() => onConnect({ app, need })} data-testid={`app-connect-${app.id}`}>{APPS.connect}</Button>
        ) : null}
        {at.manages ? (
          <Button variant="ghost" size="icon" aria-label={APPS.details(app.name)} onClick={() => navigate(managePath(name, `apps/${app.id}`))} data-testid={`app-manage-${app.id}`}>
            <SlidersHorizontal className="size-4" />
          </Button>
        ) : null}
      </div>
      {app.accounts.map((account) => (
        <div key={account.id} className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between" data-testid={`account-${account.id}`}>
          <span className="min-w-0 text-xs break-words text-subtle-foreground sm:pt-2">{account.label}</span>
          {may ? (
            <Confirmed
              variant="outline"
              label={APPS.remove}
              body={shared ? APPS.removeShared(account.label) : APPS.removeOwn(account.label)}
              testID={`account-remove-${account.id}`}
              onConfirm={async () => {
                await api.removeAccount(name, account.id);
                onChanged();
              }}
            />
          ) : null}
        </div>
      ))}
      {at.canManage && !at.manages ? (
        <Confirmed
          variant="ghost"
          label={APPS.removeApp}
          body={APPS.removeAppBody(app.name)}
          testID={`app-remove-${app.id}`}
          onConfirm={async () => {
            await api.removeApp(name, app.id);
            onChanged();
          }}
        />
      ) : null}
    </li>
  );
}

/** What the sheet is on: the catalog, or one account. */
type Sheet = { on: 'catalog' } | ({ on: 'account' } & Target);

/** The apps of the integration `name`, whose display name is `service`. */
export function IntegrationApps({ name, service }: { name: string; service: string }) {
  const { api, navigate } = useApp();
  const read = useRead(() => api.integration(name), [api, name]);
  const [sheet, setSheet] = useState<Sheet | null>(null);
  const at = read.data;
  const close = () => {
    setSheet(null);
    read.again();
  };
  const added = (app: IntegrationApp) => {
    const need = missing(app);
    if (need) setSheet({ on: 'account', app, need });
    else close();
  };
  // An app that needs no account is only a manager's concern, unless a person can put a schedule of their own on it
  // here: its workflows are in the channels and in Work.
  const apps = at ? at.apps.filter((a) => at.canManage || at.manages || a.needs.length) : [];
  return (
    <div className="flex flex-col gap-3 rounded-(--radius-control) border border-border p-3" data-testid={`apps-${name}`}>
      <div className="flex items-center gap-3">
        <h3 className="min-w-0 flex-1 text-sm font-medium">{APPS.title}</h3>
        {at?.canManage ? (
          <Button variant="outline" size="sm" onClick={() => setSheet({ on: 'catalog' })} data-testid={`apps-add-${name}`}>
            <Plus />
            {APPS.add}
          </Button>
        ) : null}
      </div>
      {at === null ? (
        read.state === 'failed' || read.state === 'missing' ? (
          <div className="flex flex-col items-start gap-2">
            <Problem text={messageOf(read.error)} testID={`apps-problem-${name}`} />
            <Button variant="outline" size="sm" onClick={read.again}>{CHAT.tryAgain}</Button>
          </div>
        ) : (
          <p className="text-xs text-subtle-foreground">{CHAT.loading}</p>
        )
      ) : (
        <>
          {read.state === 'stale' ? <Problem text={messageOf(read.error)} testID={`apps-problem-${name}`} /> : null}
          {apps.length ? (
            <ul className="flex flex-col">
              {apps.map((app) => (
                <App key={app.id} name={name} at={at} app={app} onConnect={(t) => setSheet({ on: 'account', ...t })} onChanged={read.again} />
              ))}
            </ul>
          ) : (
            <p className="text-xs text-subtle-foreground" data-testid={`apps-none-${name}`}>{APPS.none}</p>
          )}
          {at.canManage ? null : <p className="text-xs text-subtle-foreground" data-testid={`apps-managers-${name}`}>{APPS.managers}</p>}
          {at.manages ? (
            <div className="flex flex-wrap gap-x-4">
              <button type="button" className="link-action" onClick={() => navigate(managePath(name, 'activity'))} data-testid={`apps-activity-${name}`}>{APPS.activity}</button>
              {at.canManage ? <button type="button" className="link-action" onClick={() => navigate(managePath(name, 'groups'))} data-testid={`apps-groups-${name}`}>{APPS.groups}</button> : null}
            </div>
          ) : null}
        </>
      )}
      <ResponsiveSheet
        form
        open={sheet !== null}
        onOpenChange={(open) => (open ? null : close())}
        title={sheet?.on === 'account' ? APPS.connectApp(sheet.app.name) : APPS.add}
        description={sheet?.on === 'account' ? undefined : APPS.addBody(service)}
      >
        {sheet?.on === 'account' && at ? (
          <ConnectAccount key={`${sheet.app.id}/${sheet.need.requirement}`} name={name} target={sheet} onDone={close} />
        ) : sheet ? (
          <Catalog name={name} manages={at?.manages === true} onAdded={added} />
        ) : null}
      </ResponsiveSheet>
    </div>
  );
}
