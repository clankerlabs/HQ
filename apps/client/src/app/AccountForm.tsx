// src/app/AccountForm.tsx -- giving an app its account, here: what the service asks for is typed in, or the person
// signs in at the service and comes back (`/account/return`, src/app/AccountReturn.tsx). Where a service lets
// people sign in only through an app of the team's own, a manager makes that once, on the same screen (TeamApp.tsx).
//
// What is typed goes to the integration through gateway and is held by neither: the form is gone once it took.

import { useState, type FormEvent } from 'react';

import { Button, Segmented } from '@clankerlabs/common/ui';
import type { AccountConnection, AccountMethod } from '@/api.ts';
import { APPS } from '@/copy.ts';
import { useApp } from './AppContext.tsx';
import { Problem } from './Confirmed.tsx';
import { FormFields } from './FormFields.tsx';
import { TeamApp } from './TeamApp.tsx';
import { useForm } from './useForm.ts';
import { useSubmit } from './useSubmit.ts';

type FieldsMethod = Extract<AccountMethod, { kind: 'fields' }>;
type SignInMethod = Extract<AccountMethod, { kind: 'sign-in' }>;

interface Common {
  /** The integration's name. */
  name: string;
  connection: AccountConnection;
  onConnected: () => void;
}

function Typed({ name, connection, method, onConnected }: Common & { method: FieldsMethod }) {
  const { api } = useApp();
  const { values, setValues, missing, read } = useForm(method.fields);
  const sending = useSubmit();
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const content = read();
    if (content && (await sending.run(() => api.giveAccount(name, connection.id, method.id, content)))) onConnected();
  };
  return (
    <form onSubmit={submit} className="flex flex-col gap-4" data-testid="account-fields">
      <FormFields fields={method.fields} values={values} onChange={setValues} />
      <Problem text={missing ?? sending.error} testID="account-problem" />
      <Button type="submit" className="self-start" disabled={sending.busy} data-testid="account-save">{sending.busy ? APPS.saving : APPS.save}</Button>
    </form>
  );
}

function SignIn({ name, connection, method, onConnected, onSaved }: Common & { method: SignInMethod; onSaved: (c: AccountConnection) => void }) {
  const { api } = useApp();
  const [changing, setChanging] = useState(false);
  const leaving = useSubmit();
  const { setup } = method;
  if (setup && (changing || !method.ready))
    return (
      <TeamApp
        name={name}
        connection={connection}
        method={method}
        setup={setup}
        onSaved={(c) => {
          setChanging(false);
          onSaved(c);
        }}
      />
    );
  if (!method.ready) return <p className="text-sm text-body" data-testid="signin-ask">{APPS.setupNeeded(method.label)}</p>;
  const go = () =>
    leaving.run(async () => {
      const { url } = await api.signInAccount(name, connection.id, method.id);
      if (url) globalThis.location.assign(url);
      else onConnected();
    });
  return (
    <div className="flex flex-col items-start gap-3">
      <Problem text={leaving.error} testID="account-problem" />
      <Button disabled={leaving.busy} onClick={go} data-testid="account-signin">{leaving.busy ? APPS.opening : APPS.signIn(method.label)}</Button>
      {setup ? <Button variant="ghost" size="sm" onClick={() => setChanging(true)} data-testid="signin-change">{APPS.changeSetup}</Button> : null}
    </div>
  );
}

/** What the connection offers: signing in wherever the service has it, and typing a token in only when it is asked for. */
export function AccountForm({ name, connection, onConnected }: Common) {
  const [at, setAt] = useState(connection);
  const methods = at.methods ?? [];
  const signIns = methods.filter((m) => m.kind === 'sign-in');
  const typed = methods.filter((m) => m.kind === 'fields');
  const [typing, setTyping] = useState(false);
  const [way, setWay] = useState('');
  const offered: AccountMethod[] = typing || !signIns.length ? typed : signIns;
  const method = offered.find((m) => m.id === way) ?? offered[0];
  if (!method) return null;
  return (
    <div className="flex flex-col gap-4" data-testid="account-form">
      {offered.length > 1 ? (
        <Segmented label={APPS.ways} testID="account-way" value={method.id} onChange={setWay} options={offered.map((m) => ({ value: m.id, label: m.kind === 'fields' ? m.label : m.id }))} />
      ) : null}
      {method.kind === 'fields' ? (
        <Typed key={method.id} name={name} connection={at} method={method} onConnected={onConnected} />
      ) : (
        <SignIn key={method.id} name={name} connection={at} method={method} onConnected={onConnected} onSaved={setAt} />
      )}
      {signIns.length && typed.length ? (
        <button type="button" className="link-action self-start" onClick={() => setTyping((t) => !t)} data-testid="account-other-way">{typing ? APPS.signInInstead : APPS.typeInstead}</button>
      ) : null}
    </div>
  );
}
