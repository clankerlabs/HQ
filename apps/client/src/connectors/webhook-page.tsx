// src/connectors/webhook-page.tsx -- what a person does at the service itself for a webhook that is made by hand there: add
// it, with the address and the secret this shows, or remove it once the app no longer listens.

import { useState, type FormEvent } from "react";

import { Button, Input, Label } from "@clankerlabs/common/ui";
import type { WebhookSetup } from "@/api/answers.ts";
import { Markdown } from "@/chat/markdown.tsx";
import { MANAGE } from "@/copy/index.ts";
import { managePath } from "@/app/places.ts";
import { useApp } from "../app/app-context.tsx";
import { Problem } from "../app/confirmed.tsx";
import { FormFields } from "../app/form-fields-view.tsx";
import { Page, Screen, Unread } from "../app/screen.tsx";
import { ToCopy } from "../app/to-copy.tsx";
import { useForm } from "../app/use-form.ts";
import { useRead } from "../app/use-read.ts";
import { useSubmit } from "../app/use-submit.ts";

interface Todo<S extends WebhookSetup["step"]> {
  app: string;
  webhook: string;
  setup: Extract<WebhookSetup, { step: S }>;
  onNext: (setup: WebhookSetup) => void;
}

function Add({ app, webhook, setup, onNext }: Todo<"set">) {
  const { api } = useApp();
  const { values, setValues, missing, read } = useForm(setup.fields);
  const [secret, setSecret] = useState("");
  const sending = useSubmit();
  const submit = (e: FormEvent) => {
    e.preventDefault();
    const content = read();
    if (content)
      void sending.run(async () =>
        onNext(
          await api.finishWebhook(app, webhook, {
            values: content,
            revision: setup.revision,
            ...(secret.trim() ? { secret: secret.trim() } : {}),
          }),
        ),
      );
  };
  return (
    <form
      onSubmit={submit}
      className="flex flex-col gap-5"
      data-testid="webhook-add"
    >
      <Markdown text={setup.instructions} className="text-sm" />
      <ToCopy
        title={MANAGE.webhookAddress}
        value={setup.address}
        testID="webhook-address"
      />
      {setup.secret ? (
        <ToCopy
          title={MANAGE.webhookSecret}
          value={setup.secret}
          testID="webhook-secret"
        />
      ) : null}
      <FormFields fields={setup.fields} values={values} onChange={setValues} />
      {setup.asksSecret ? (
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="webhook-given-secret">
            {MANAGE.webhookSecretAsk}
          </Label>
          <Input
            id="webhook-given-secret"
            type="password"
            value={secret}
            onChange={(e) => setSecret(e.target.value)}
            autoComplete="new-password"
            data-testid="webhook-given-secret"
          />
        </div>
      ) : null}
      <Problem text={missing ?? sending.error} testID="webhook-problem" />
      <Button
        type="submit"
        className="self-start"
        disabled={sending.busy}
        data-testid="webhook-done"
      >
        {MANAGE.webhookDone}
      </Button>
    </form>
  );
}

function Remove({ app, webhook, setup, onNext }: Todo<"remove">) {
  const { api } = useApp();
  const sending = useSubmit();
  return (
    <div className="flex flex-col gap-5" data-testid="webhook-remove">
      <p className="text-sm text-body">{MANAGE.webhookRemoveBody}</p>
      <ToCopy
        title={MANAGE.webhookAddress}
        value={setup.address}
        testID="webhook-address"
      />
      <Problem text={sending.error} testID="webhook-problem" />
      <Button
        className="self-start"
        disabled={sending.busy}
        onClick={() =>
          sending.run(async () =>
            onNext(await api.webhookRemoved(app, webhook)),
          )
        }
        data-testid="webhook-removed"
      >
        {MANAGE.webhookRemoved}
      </Button>
    </div>
  );
}

/** `/manage/<integration>/apps/<app>/webhooks/<webhook>`. */
export function WebhookPage({
  integration,
  app,
  webhook,
}: {
  integration: string;
  app: string;
  webhook: string;
}) {
  const { api, navigate } = useApp();
  const read = useRead(
    () => api.webhookSetup(app, webhook),
    [api, app, webhook],
  );
  const [next, setNext] = useState<WebhookSetup | null>(null);
  const setup = next ?? read.data;
  const back = managePath(integration, `apps/${app}`);
  const removing = read.data?.step === "remove";
  return (
    <Screen
      title={removing ? MANAGE.webhookRemoveTitle : MANAGE.webhookTitle}
      back={back}
      deep
      testID="webhook-page"
    >
      {setup === null ? (
        <Unread read={read} />
      ) : (
        <Page narrow>
          {setup.step === "set" ? (
            <Add app={app} webhook={webhook} setup={setup} onNext={setNext} />
          ) : null}
          {setup.step === "remove" ? (
            <Remove
              app={app}
              webhook={webhook}
              setup={setup}
              onNext={setNext}
            />
          ) : null}
          {setup.step === "done" ? (
            <>
              <p className="text-sm" role="status" data-testid="webhook-said">
                {removing ? MANAGE.webhookGone : MANAGE.webhookSaid}
              </p>
              <Button
                className="self-start"
                onClick={() => navigate(back)}
                data-testid="webhook-back"
              >
                {MANAGE.webhookBack}
              </Button>
            </>
          ) : null}
        </Page>
      )}
    </Screen>
  );
}
