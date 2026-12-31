// src/connectors/account-form.tsx -- the two ways an account is given (account-page.tsx): what the service asks for is typed in,
// or the person signs in at the service and comes back (`/account/return`, account-return.tsx).
//
// What is typed goes to the integration through gateway and is held by neither: the form is gone once it took.

import { useState, type FormEvent } from "react";

import { Button } from "@clankerlabs/common/ui";
import type { AccountConnection, AccountMethod } from "@/api/answers.ts";
import { CONNECTORS } from "@/copy/index.ts";
import { useApp } from "../app/app-context.tsx";
import { Problem } from "../app/confirmed.tsx";
import { remember, useGoesOn } from "./connecting-store.ts";
import { FormFields } from "../app/form-fields-view.tsx";
import { TeamSetup } from "./team-app.tsx";
import { useForm } from "../app/use-form.ts";
import { useSubmit } from "../app/use-submit.ts";

interface Common {
  /** The integration's name. */
  name: string;
  connection: AccountConnection;
  /** It is somewhere else now: the page reads it again. */
  onChanged: () => void;
}

export function KeyForm({
  name,
  connection,
  method,
  onChanged,
}: Common & { method: Extract<AccountMethod, { kind: "fields" }> }) {
  const { api } = useApp();
  const { values, setValues, missing, read } = useForm(method.fields);
  const sending = useSubmit();
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const content = read();
    if (
      content &&
      (await sending.run(() =>
        api.giveAccount(name, connection.id, method.id, content),
      ))
    )
      onChanged();
  };
  return (
    <form
      onSubmit={submit}
      className="flex flex-col gap-4"
      data-testid="account-fields"
    >
      <FormFields fields={method.fields} values={values} onChange={setValues} />
      <Problem text={missing ?? sending.error} testID="account-problem" />
      <Button
        type="submit"
        className="self-start"
        disabled={sending.busy}
        data-testid="account-save"
      >
        {sending.busy ? CONNECTORS.opening : CONNECTORS.connect}
      </Button>
    </form>
  );
}

export function SignIn({
  name,
  connection,
  method,
  label,
  goesOn,
  onChanged,
}: Common & {
  method: Extract<AccountMethod, { kind: "sign-in" }>;
  label: string;
  goesOn: boolean;
}) {
  const { api } = useApp();
  const [changing, setChanging] = useState(false);
  const leaving = useSubmit();
  const { setup } = method;
  const go = () =>
    leaving.run(async () => {
      const { url } = await api.signInAccount(name, connection.id, method.id);
      if (!url) return onChanged();
      remember(connection.id, { left: "sign-in" });
      globalThis.location.assign(url);
      return undefined;
    });
  useGoesOn(connection.id, goesOn, go);
  if (setup && changing) {
    const changed = () => {
      setChanging(false);
      onChanged();
    };
    return (
      <TeamSetup
        name={name}
        connection={connection}
        method={method}
        setup={setup}
        onChanged={changed}
        onBack={() => setChanging(false)}
      />
    );
  }
  return (
    <div className="flex flex-col items-start gap-3">
      <Problem text={leaving.error} testID="account-problem" />
      <Button disabled={leaving.busy} onClick={go} data-testid="account-signin">
        {leaving.busy ? CONNECTORS.opening : label}
      </Button>
      {setup ? (
        <button
          type="button"
          className="link-action"
          onClick={() => setChanging(true)}
          data-testid="signin-change"
        >
          {CONNECTORS.changeSetup}
        </button>
      ) : null}
    </div>
  );
}
