// src/connectors/manage-app.tsx -- one app of an integration, on a page of its own behind its card in Settings: who may use
// it, what it does at a set time, what a service tells it, and its code. A section is there only when the app has
// something for it, or a manager to decide it. Everything is read from the integration (gateway's
// src/integrations-manage.js), and every change answers with the app as it is then.

import { useState, type FormEvent } from "react";

import {
  Badge,
  Button,
  Label,
  Segmented,
  Switch,
} from "@clankerlabs/common/ui";
import type {
  Audience,
  Integration,
  IntegrationApp,
  ManagedApp,
  Schedule,
  Webhook,
} from "@/api/answers.ts";
import { lineOf } from "@/connectors/connectors.ts";
import { CONNECTORS, MANAGE } from "@/copy/index.ts";
import { toggled } from "@/app/form-fields.ts";
import { timingOf, webhookState, wordsOf } from "@/connectors/manage.ts";
import { managePath, youPath } from "@/app/places.ts";
import { ago, until } from "@/team/workspace.ts";
import { AccountsOf } from "./accounts-of.tsx";
import { useApp } from "../app/app-context.tsx";
import { AskManager } from "./ask-manager.tsx";
import { useConnect } from "./connecting-store.ts";
import { Unshown } from "./connectors-view.tsx";
import { Confirmed, Problem } from "../app/confirmed.tsx";
import { CheckRow, FormFields } from "../app/form-fields-view.tsx";
import { useNow } from "../app/hooks.ts";
import { Page, Screen, Section, Unread } from "../app/screen.tsx";
import { useForm } from "../app/use-form.ts";
import { useRead } from "../app/use-read.ts";
import { useSubmit } from "../app/use-submit.ts";

const TICK_MS = 30_000;
const AUDIENCES = ["everyone", "groups", "creator"] as const;

interface Part {
  integration: string;
  app: ManagedApp;
  onChanged: (app: ManagedApp) => void;
}

/** Whose account it uses, and connecting one: the same as on its line in Settings. Nothing where it needs none. */
function Account({
  integration,
  at,
  app,
  onChanged,
}: {
  integration: string;
  at: Integration;
  app: IntegrationApp;
  onChanged: () => void;
}) {
  const connecting = useConnect(integration);
  const line = lineOf(app, at.canManage);
  return (
    <Section title={CONNECTORS.account} testID="manage-account">
      {line.is === "connect" ? (
        <>
          <p className="text-sm text-body">{CONNECTORS.waits}</p>
          <Problem text={connecting.error} testID="manage-connect-problem" />
          <Button
            className="self-start"
            disabled={connecting.busy}
            onClick={() =>
              connecting.connect(app.id, line.need.requirement, {
                start: app.starts,
              })
            }
            data-testid="manage-connect"
          >
            {connecting.busy ? CONNECTORS.opening : CONNECTORS.connect}
          </Button>
        </>
      ) : line.is === "ask" ? (
        <>
          <p className="text-sm text-body">{CONNECTORS.notSetUp(app.name)}</p>
          <AskManager managers={at.managers ?? []} app={app.name} />
        </>
      ) : null}
      <AccountsOf
        name={integration}
        app={app}
        canManage={at.canManage}
        onChanged={onChanged}
      />
    </Section>
  );
}

function WhoMayUse({ integration, app, onChanged }: Part) {
  const { api, navigate } = useApp();
  const [who, setWho] = useState<Audience["who"]>(app.access.who);
  const [groups, setGroups] = useState<readonly string[]>(app.access.groups);
  const [missing, setMissing] = useState(false);
  const saving = useSubmit();
  const all = app.groups ?? [];
  const same =
    who === app.access.who &&
    (who !== "groups" ||
      (groups.length === app.access.groups.length &&
        groups.every((g) => app.access.groups.includes(g))));
  const save = () => {
    const none = who === "groups" && !groups.length;
    setMissing(none);
    if (!none)
      void saving.run(async () =>
        onChanged(
          await api.setAudience(integration, app.id, {
            who,
            groups: who === "groups" ? [...groups] : [],
            revision: app.access.revision,
          }),
        ),
      );
  };
  return (
    <Section title={MANAGE.who} testID="manage-who">
      <Segmented
        grid
        label={MANAGE.who}
        testID="who"
        value={who}
        onChange={setWho}
        options={AUDIENCES.map((a) => ({
          value: a,
          label: MANAGE.audience[a],
        }))}
      />
      {who === "groups" ? (
        <div className="flex flex-col items-start">
          {all.map((g) => (
            <CheckRow
              key={g.id}
              testID={`who-group-${g.id}`}
              label={g.name}
              on={groups.includes(g.id)}
              onFlip={(yes) => setGroups(toggled(groups, g.id, yes))}
            />
          ))}
          {all.length ? null : (
            <p className="text-sm text-subtle-foreground">{MANAGE.noGroups}</p>
          )}
          <button
            type="button"
            className="link-action"
            onClick={() => navigate(managePath(integration, "groups"))}
          >
            {MANAGE.makeGroup}
          </button>
        </div>
      ) : null}
      <p className="text-xs text-subtle-foreground">
        {MANAGE.audienceNote[who]}
      </p>
      <Problem
        text={missing ? MANAGE.pickGroup : saving.error}
        testID="who-problem"
      />
      {same ? null : (
        <Button
          className="self-start"
          disabled={saving.busy}
          onClick={save}
          data-testid="who-save"
        >
          {saving.busy ? MANAGE.saving : MANAGE.save}
        </Button>
      )}
    </Section>
  );
}

function ScheduleRow({
  integration,
  app,
  onChanged,
  schedule: s,
  now,
}: Part & { schedule: Schedule; now: number }) {
  const { api, navigate } = useApp();
  const changing = useSubmit();
  const may = !s.shared || app.canManage;
  const set = (to: { on: boolean; ask?: boolean }) =>
    changing.run(async () =>
      onChanged(await api.setSchedule(integration, app.id, s.name, to)),
    );
  const own = (ask: boolean) => (s.shared ? {} : { ask });
  const id = `schedule-${s.name}`;
  const said = [
    timingOf(s, now),
    s.shared ? MANAGE.shared : MANAGE.mine,
    s.running && !s.waiting
      ? MANAGE.running
      : s.nextAt
        ? MANAGE.next(until(now, Date.parse(s.nextAt)))
        : null,
    s.last?.at
      ? MANAGE.last(
          MANAGE.went[s.last.status] ?? MANAGE.ended,
          ago(now, Date.parse(s.last.at)),
        )
      : null,
  ];
  return (
    <li
      className="flex flex-col gap-2 border-t border-border pt-4 first:border-t-0 first:pt-0"
      data-testid={id}
    >
      <div className="flex items-start justify-between gap-4">
        <Label
          htmlFor={id}
          className="min-w-0 flex-1 flex-col items-start gap-1 font-normal"
        >
          <span className="text-sm font-medium break-words">
            {wordsOf(s.name)}
          </span>
          <span className="text-xs text-subtle-foreground">
            {said.filter(Boolean).join(" · ")}
          </span>
        </Label>
        <Switch
          id={id}
          checked={s.on}
          disabled={!may || changing.busy || (!s.on && s.needsAccount)}
          onCheckedChange={(on) => void set({ on, ...own(s.ask) })}
          data-testid={`${id}-on`}
        />
      </div>
      {s.needsAccount ? (
        <p className="text-xs text-warning">{MANAGE.needsAccount}</p>
      ) : null}
      {s.waiting ? (
        <div className="flex flex-wrap items-center gap-3">
          <span className="text-sm text-warning">{MANAGE.waiting}</span>
          <Button
            size="sm"
            onClick={() => navigate(`/approve/run/${s.waiting}`)}
            data-testid={`${id}-answer`}
          >
            {MANAGE.answer}
          </Button>
        </div>
      ) : null}
      {s.on && !s.shared ? (
        <CheckRow
          testID={`${id}-ask`}
          label={MANAGE.ask}
          on={s.ask}
          onFlip={(ask) => void set({ on: true, ask })}
        />
      ) : null}
      {s.on && may && !s.running ? (
        <Button
          variant="outline"
          size="sm"
          className="self-start"
          disabled={changing.busy}
          onClick={() =>
            changing.run(async () =>
              onChanged(await api.runSchedule(integration, app.id, s.name)),
            )
          }
          data-testid={`${id}-run`}
        >
          {MANAGE.runNow}
        </Button>
      ) : null}
      <Problem text={changing.error} testID={`${id}-problem`} />
    </li>
  );
}

/** What is said of a webhook beside its name. One that is still to be set up has its button instead. */
const HOOK_BADGE = {
  on: ["success", MANAGE.webhookOn],
  setup: null,
  soon: ["secondary", MANAGE.webhookSoon],
  failed: ["destructive", MANAGE.webhookFailed],
  off: ["secondary", MANAGE.webhookOff],
  over: ["secondary", MANAGE.webhookOff],
} as const;

function WebhookRow({
  integration,
  app,
  onChanged,
  hook,
}: Part & { hook: Webhook }) {
  const { api, navigate } = useApp();
  const state = webhookState(hook);
  const badge = HOOK_BADGE[state];
  const fields = hook.settings?.fields ?? null;
  const [open, setOpen] = useState(false);
  const { values, setValues, missing, read } = useForm(fields ?? []);
  const sending = useSubmit();
  const id = `webhook-${hook.id ?? hook.name}`;
  const give = async (e?: FormEvent) => {
    e?.preventDefault();
    const content = read();
    if (
      content &&
      (await sending.run(async () =>
        onChanged(
          await api.setWebhook(
            integration,
            app.id,
            hook.name,
            hook.account,
            content,
          ),
        ),
      ))
    )
      setOpen(false);
  };
  const toSetup = () =>
    navigate(managePath(integration, `apps/${app.id}/webhooks/${hook.id}`));
  const start = () => (fields?.length ? setOpen(true) : void give());
  return (
    <li
      className="flex flex-col gap-2 border-t border-border pt-4 first:border-t-0 first:pt-0"
      data-testid={id}
      data-state={state}
    >
      <div className="flex items-start gap-3">
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <span className="text-sm font-medium break-words">
            {wordsOf(hook.name)}
          </span>
          <span className="text-xs break-words text-subtle-foreground">
            {hook.accountLabel}
          </span>
        </div>
        {badge ? <Badge variant={badge[0]}>{badge[1]}</Badge> : null}
      </div>
      {state === "over" ? (
        <p className="text-xs text-subtle-foreground">{MANAGE.webhookOver}</p>
      ) : null}
      {hook.settings && !fields ? (
        <p className="text-xs text-subtle-foreground">
          {MANAGE.webhookUnknown}
        </p>
      ) : null}
      {open && fields ? (
        <form
          onSubmit={give}
          className="flex flex-col gap-4"
          data-testid={`${id}-form`}
        >
          <FormFields fields={fields} values={values} onChange={setValues} />
          <Button
            type="submit"
            className="self-start"
            disabled={sending.busy}
            data-testid={`${id}-save`}
          >
            {sending.busy ? MANAGE.saving : MANAGE.save}
          </Button>
        </form>
      ) : (
        <div className="flex flex-wrap items-start gap-2">
          {state === "setup" ? (
            <Button size="sm" onClick={toSetup} data-testid={`${id}-finish`}>
              {MANAGE.webhookFinish}
            </Button>
          ) : null}
          {state === "over" ? (
            <Button
              variant="outline"
              size="sm"
              onClick={toSetup}
              data-testid={`${id}-finish`}
            >
              {MANAGE.webhookRemove}
            </Button>
          ) : null}
          {state === "failed" ? (
            <Button
              size="sm"
              disabled={sending.busy}
              onClick={() =>
                sending.run(async () =>
                  onChanged(
                    await api.retryWebhook(integration, app.id, hook.id ?? ""),
                  ),
                )
              }
              data-testid={`${id}-retry`}
            >
              {MANAGE.webhookRetry}
            </Button>
          ) : null}
          {state === "off" && fields ? (
            <Button
              size="sm"
              disabled={sending.busy}
              onClick={start}
              data-testid={`${id}-set`}
            >
              {MANAGE.webhookSet}
            </Button>
          ) : null}
          {state !== "off" && state !== "over" && fields?.length ? (
            <Button
              variant="outline"
              size="sm"
              onClick={() => setOpen(true)}
              data-testid={`${id}-change`}
            >
              {MANAGE.webhookChange}
            </Button>
          ) : null}
          {hook.id && state !== "over" ? (
            <Confirmed
              variant="outline"
              label={MANAGE.webhookStop}
              body={MANAGE.webhookStopBody}
              testID={`${id}-stop`}
              onConfirm={async () => {
                await api.stopWebhook(app.id, hook.id ?? "");
                onChanged(await api.managedApp(integration, app.id));
              }}
            />
          ) : null}
        </div>
      )}
      <Problem text={missing ?? sending.error} testID={`${id}-problem`} />
    </li>
  );
}

/** `/manage/<integration>/apps/<app>`. */
export function ManageApp({
  integration,
  app: id,
}: {
  integration: string;
  app: string;
}) {
  const { api, navigate } = useApp();
  const now = useNow(TICK_MS);
  const read = useRead(
    () => api.managedApp(integration, id),
    [api, integration, id],
  );
  const there = useRead(() => api.integration(integration), [api, integration]);
  const [changed, setChanged] = useState<ManagedApp | null>(null);
  const app = changed ?? read.data;
  if (app === null)
    return (
      <Screen
        title={CONNECTORS.accountTitle}
        back={youPath("connectors")}
        deep
        testID="manage-app"
      >
        <Unread read={read} testID="manage-app-read" />
      </Screen>
    );
  const at = there.data;
  const listed = at?.apps.find((a) => a.id === id);
  const account =
    at && listed?.needs.length ? (
      <Account
        integration={integration}
        at={at}
        app={listed}
        onChanged={there.again}
      />
    ) : null;
  // An account that is missing is what there is to do; one that is there comes after what the connector does.
  const missing =
    !!listed &&
    !!at &&
    ["connect", "ask"].includes(lineOf(listed, at.canManage).is);
  const part: Part = { integration, app, onChanged: setChanged };
  return (
    <Screen
      title={app.name}
      back={youPath("connectors")}
      deep
      testID="manage-app"
    >
      <Page narrow>
        {at === null && there.error ? (
          <Section title={CONNECTORS.account}>
            <Unshown again={there.again} />
          </Section>
        ) : null}
        {missing ? account : null}
        {app.schedules.length ? (
          <Section title={MANAGE.schedules} testID="manage-schedules">
            <ul className="flex flex-col gap-4">
              {app.schedules.map((s) => (
                <ScheduleRow key={s.name} {...part} schedule={s} now={now} />
              ))}
            </ul>
          </Section>
        ) : null}
        {app.webhooks.length ? (
          <Section title={MANAGE.webhooks} testID="manage-webhooks">
            <ul className="flex flex-col gap-4">
              {app.webhooks.map((h) => (
                <WebhookRow
                  key={`${h.account}/${h.id ?? h.name}`}
                  {...part}
                  hook={h}
                />
              ))}
            </ul>
          </Section>
        ) : null}
        {app.schedules.length || app.webhooks.length ? null : (
          <p
            className="px-1 text-sm text-subtle-foreground"
            data-testid="manage-nothing"
          >
            {MANAGE.nothing}
          </p>
        )}
        {missing ? null : account}
        {/* What works by itself is used by nobody. */}
        {app.canManage && !listed?.starts ? (
          <WhoMayUse key={app.access.revision} {...part} />
        ) : null}
        {app.canManage ? (
          <button
            type="button"
            className="link-action self-start px-1"
            onClick={() =>
              navigate(managePath(integration, `apps/${app.id}/code`))
            }
            data-testid="manage-code"
          >
            {MANAGE.codeOpen}
          </button>
        ) : null}
        {app.canManage ? (
          <Confirmed
            variant="outline"
            label={CONNECTORS.remove(app.name)}
            body={CONNECTORS.removeBody(app.name)}
            testID="manage-remove"
            onConfirm={async () => {
              await api.removeApp(integration, app.id);
              navigate(youPath("connectors"), { replace: true });
            }}
          />
        ) : null}
      </Page>
    </Screen>
  );
}
