// src/app/TeamApp.tsx -- the team's own app at a service that lets people sign in only through one. A manager makes it
// once, with as little typing as the service allows (gateway's src/team-apps.js):
//
//   button   GitHub makes it: one button here, one there, and nothing is copied (AppMade.tsx, AppInstalled.tsx)
//   file     Google hands over a file, which is chosen here
//   form     Slack's form opens filled in, and two values are copied from it
//   by hand  any other: the address goes there, and two values come back

import { useState, type ChangeEvent, type FormEvent } from 'react';
import { ExternalLink } from 'lucide-react';

import { Button, Input, Label } from '@clankerlabs/common/ui';
import type { AccountConnection, AccountMethod, SignInSetup } from '@/api.ts';
import { Markdown } from '@/chat/Markdown.tsx';
import { clientOf } from '@/client-file.ts';
import { APPS } from '@/copy.ts';
import { useApp } from './AppContext.tsx';
import { Problem } from './Confirmed.tsx';
import { Select } from './FormFields.tsx';
import { ToCopy } from './ToCopy.tsx';
import { useSubmit } from './useSubmit.ts';

interface Common {
  /** The integration's name. */
  name: string;
  connection: AccountConnection;
  method: Extract<AccountMethod, { kind: 'sign-in' }>;
  setup: SignInSetup;
  onSaved: (c: AccountConnection) => void;
}

/** Goes to `to` with `manifest`, as a form of the page would: GitHub takes it from a browser alone. */
function post(to: string, manifest: unknown) {
  const form = document.createElement('form');
  form.method = 'post';
  form.action = to;
  const field = document.createElement('input');
  field.type = 'hidden';
  field.name = 'manifest';
  field.value = JSON.stringify(manifest);
  form.append(field);
  document.body.append(form);
  form.submit();
}

function WithButton({ name, connection, method, owners }: Common & { owners: readonly string[] }) {
  const { api } = useApp();
  const [owner, setOwner] = useState(owners[0] ?? '');
  const leaving = useSubmit();
  const go = () =>
    leaving.run(async () => {
      const { to, manifest } = await api.makeApp(name, connection.id, method.id, owner);
      post(to, manifest);
    });
  return (
    <div className="flex flex-col gap-4" data-testid="app-button">
      <p className="text-sm text-body">{APPS.makeBody(method.label)}</p>
      {owners.length ? (
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="app-owner">{APPS.owner}</Label>
          <Select id="app-owner" value={owner} onChange={setOwner}>
            {owners.map((o) => <option key={o} value={o}>{o}</option>)}
            <option value="">{APPS.ownerMe}</option>
          </Select>
        </div>
      ) : null}
      <Problem text={leaving.error} testID="app-problem" />
      <Button className="self-start" disabled={leaving.busy} onClick={go} data-testid="app-make">{leaving.busy ? APPS.opening : APPS.make(method.label)}</Button>
    </div>
  );
}

const Outside = ({ href, children }: { href: string; children: string }) => (
  <Button asChild variant="secondary" className="self-start">
    <a href={href} target="_blank" rel="noopener noreferrer" data-testid="app-page">
      {children}
      <ExternalLink />
    </a>
  </Button>
);

function WithFile({ name, connection, method, setup, onSaved, page }: Common & { page: string }) {
  const { api } = useApp();
  const [wrong, setWrong] = useState<string | null>(null);
  const saving = useSubmit();
  const chosen = async (e: ChangeEvent<HTMLInputElement>) => {
    const box = e.target;
    const file = box.files?.[0];
    if (!file) return;
    const read = clientOf(await file.text(), setup.redirectUri);
    box.value = ''; // the same file can be chosen again once it was changed
    setWrong(read.error ?? null);
    if (read.error === undefined) void saving.run(async () => onSaved(await api.saveSignIn(name, connection.id, method.id, read.clientId, read.clientSecret)));
  };
  return (
    <div className="flex flex-col gap-4" data-testid="app-file">
      <p className="text-sm text-body">{APPS.fileBody(method.label)}</p>
      {setup.guide ? <Markdown text={setup.guide} className="text-sm" /> : null}
      <ToCopy title={APPS.redirect} value={setup.redirectUri} testID="signin-redirect" />
      <Outside href={page}>{APPS.openMake(method.label)}</Outside>
      <Problem text={wrong ?? saving.error} testID="app-problem" />
      <Button asChild className="self-start has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring">
        <label className={saving.busy ? 'pointer-events-none opacity-60' : undefined}>
          {saving.busy ? APPS.opening : APPS.chooseFile}
          <input type="file" accept="application/json,.json" className="sr-only" disabled={saving.busy} onChange={chosen} data-testid="app-choose" />
        </label>
      </Button>
    </div>
  );
}

/** Its id and its secret, typed in. `page`: the service's form, filled in; without one the address is copied there by hand. */
function Typed({ name, connection, method, setup, onSaved, page }: Common & { page?: string }) {
  const { api } = useApp();
  const [id, setId] = useState(setup.clientId);
  const [secret, setSecret] = useState('');
  const saving = useSubmit();
  const submit = (e: FormEvent) => {
    e.preventDefault();
    void saving.run(async () => onSaved(await api.saveSignIn(name, connection.id, method.id, id.trim(), secret.trim())));
  };
  return (
    <form onSubmit={submit} className="flex flex-col gap-4" data-testid="signin-setup">
      <p className="text-sm text-body">{page ? APPS.formBody(method.label) : APPS.setupBody(method.label)}</p>
      {page ? (
        <Outside href={page}>{APPS.openMake(method.label)}</Outside>
      ) : (
        <>
          {setup.guide ? <Markdown text={setup.guide} className="text-sm" /> : null}
          <ToCopy title={APPS.redirect} value={setup.redirectUri} testID="signin-redirect" />
        </>
      )}
      <div className="flex flex-col gap-1.5">
        <Label htmlFor="signin-id">{APPS.clientId}</Label>
        <Input id="signin-id" value={id} onChange={(e) => setId(e.target.value)} autoComplete="off" autoCapitalize="none" autoCorrect="off" spellCheck={false} data-testid="signin-id" />
      </div>
      <div className="flex flex-col gap-1.5">
        <Label htmlFor="signin-secret">{APPS.clientSecret}</Label>
        <Input id="signin-secret" type="password" value={secret} onChange={(e) => setSecret(e.target.value)} autoComplete="new-password" data-testid="signin-secret" />
      </div>
      <Problem text={saving.error} testID="signin-setup-problem" />
      <Button type="submit" className="self-start" disabled={saving.busy || !id.trim()} data-testid="signin-save">{APPS.saveSetup}</Button>
    </form>
  );
}

export function TeamApp(p: Common) {
  const { making } = p.setup;
  const [typing, setTyping] = useState(false);
  return (
    <div className="flex flex-col gap-4">
      <h3 className="text-sm font-semibold">{APPS.setupTitle}</h3>
      {typing || !making ? <Typed {...p} /> : making.by === 'button' ? <WithButton {...p} owners={making.owners} /> : making.by === 'file' ? <WithFile {...p} page={making.page} /> : <Typed {...p} page={making.page} />}
      {making && making.by !== 'form' ? (
        <button type="button" className="link-action self-start" onClick={() => setTyping((t) => !t)} data-testid="app-other-way">{typing ? APPS.goBack : APPS.haveOne}</button>
      ) : null}
    </div>
  );
}
