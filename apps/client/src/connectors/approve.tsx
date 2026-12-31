// src/connectors/approve.tsx -- what an agent asks its person before it goes on (`/approve/<id>`, the link the agent
// gives): to allow a call of a tool, shown with all it was given, or to answer what the tool asks. Only the
// person it is for sees it, and the answer goes as them (gateway's src/tools-person.js).

import { isObject } from "@clankerlabs/common/core/values";
import { useState, type FormEvent } from "react";
import { useSearch } from "wouter";

import { Button, Label, StatePanel } from "@clankerlabs/common/ui";
import type { Approval, ApprovalAnswer } from "@/api/answers.ts";
import { APPROVE } from "@/copy/index.ts";
import { useApp } from "../app/app-context.tsx";
import { Problem } from "../app/confirmed.tsx";
import { FormFields, Select } from "../app/form-fields-view.tsx";
import { Page, Screen, Unread } from "../app/screen.tsx";
import { useForm } from "../app/use-form.ts";
import { useRead } from "../app/use-read.ts";
import { useSubmit } from "../app/use-submit.ts";

type Pending = Extract<Approval, { status: "pending" }>;

export const written = (v: unknown) =>
  typeof v === "string" ? v : JSON.stringify(v, null, 2);

/** All of `value`, and nothing left out: each of its parts on a line of its own under its name, or as written when it has none. */
const Shown = ({
  title,
  value,
  testID,
}: {
  title: string;
  value: unknown;
  testID: string;
}) => (
  <div className="flex flex-col gap-1.5">
    <span className="text-sm font-medium">{title}</span>
    <div
      className="max-h-[50vh] overflow-auto rounded-(--radius-control) bg-secondary p-3 text-sm whitespace-pre-wrap [overflow-wrap:anywhere]"
      data-testid={testID}
    >
      {isObject(value) ? (
        <dl className="flex flex-col gap-2">
          {Object.entries(value).map(([name, v]) => (
            <div key={name}>
              <dt className="text-xs text-subtle-foreground">{name}</dt>
              <dd>{written(v)}</dd>
            </div>
          ))}
        </dl>
      ) : (
        written(value)
      )}
    </div>
  </div>
);

function Ask({
  ask,
  answer,
  onOver,
}: {
  ask: Pending;
  answer: (a: ApprovalAnswer) => Promise<Approval>;
  onOver: (said: string) => void;
}) {
  const { values, setValues, missing, read } = useForm(ask.fields);
  const [remember, setRemember] = useState("");
  const sending = useSubmit();
  const give = (a: ApprovalAnswer, said: string) =>
    sending.run(async () => {
      const { status } = await answer(a);
      onOver(status === "unavailable" ? APPROVE.over : said);
    });
  const accept = (e: FormEvent) => {
    e.preventDefault();
    const content = read();
    if (content)
      void give(
        { action: "accept", content, ...(remember ? { remember } : {}) },
        ask.approval ? APPROVE.allowed : APPROVE.sent,
      );
  };
  return (
    <form
      onSubmit={accept}
      className="flex flex-col gap-5"
      data-testid="approve-ask"
    >
      <h2 className="text-lg font-semibold break-words">
        {ask.approval ? APPROVE.allow(ask.app) : APPROVE.answer(ask.app)}
      </h2>
      {ask.message ? (
        <p
          className="text-sm whitespace-pre-wrap text-body [overflow-wrap:anywhere]"
          data-testid="approve-message"
        >
          {ask.message}
        </p>
      ) : null}
      {ask.approval ? (
        <>
          <div className="flex flex-col gap-1.5">
            <span className="text-sm font-medium">{APPROVE.action}</span>
            <code
              className="font-mono text-sm break-all"
              data-testid="approve-tool"
            >
              {ask.tool}
            </code>
          </div>
          <Shown
            title={APPROVE.input}
            value={ask.input}
            testID="approve-input"
          />
        </>
      ) : null}
      {ask.terms ? (
        <Shown title={APPROVE.terms} value={ask.terms} testID="approve-terms" />
      ) : null}
      <FormFields fields={ask.fields} values={values} onChange={setValues} />
      {ask.remember.length ? (
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="approve-remember">{APPROVE.remember}</Label>
          <Select id="approve-remember" value={remember} onChange={setRemember}>
            <option value="">{APPROVE.once}</option>
            {ask.remember.map((scope) => (
              <option key={scope} value={scope}>
                {APPROVE.scopes[scope] ?? scope}
              </option>
            ))}
          </Select>
        </div>
      ) : null}
      <Problem text={missing ?? sending.error} testID="approve-problem" />
      <div className="flex flex-wrap gap-2">
        <Button type="submit" disabled={sending.busy} data-testid="approve-yes">
          {sending.busy
            ? APPROVE.sending
            : ask.approval
              ? APPROVE.yes
              : APPROVE.send}
        </Button>
        <Button
          type="button"
          variant="outline"
          disabled={sending.busy}
          onClick={() =>
            give(
              { action: "decline" },
              ask.approval ? APPROVE.refused : APPROVE.sent,
            )
          }
          data-testid="approve-no"
        >
          {ask.approval ? APPROVE.no : APPROVE.skip}
        </Button>
      </div>
    </form>
  );
}

function Asked({
  read,
  answer,
}: {
  read: ReturnType<typeof useRead<Approval>>;
  answer: (a: ApprovalAnswer) => Promise<Approval>;
}) {
  const [said, setSaid] = useState<string | null>(null);
  const ask = read.data;
  return (
    <Screen title={APPROVE.title} testID="approve">
      {said !== null ? (
        <StatePanel title={said} testID="approve-said" />
      ) : ask === null ? (
        <Unread read={read} testID="approve-read" />
      ) : ask.status === "pending" ? (
        <Page narrow>
          <Ask ask={ask} answer={answer} onOver={setSaid} />
        </Page>
      ) : (
        <StatePanel
          title={ask.status === "answered" ? APPROVE.answered : APPROVE.over}
          testID="approve-said"
        />
      )}
    </Screen>
  );
}

export function Approve({ id }: { id: string }) {
  const { api } = useApp();
  const search = useSearch();
  const read = useRead(() => api.approval(id, search), [api, id, search]);
  return (
    <Asked read={read} answer={(a) => api.answerApproval(id, search, a)} />
  );
}

/** The same for a run of a schedule that asks first (`/approve/run/<run>`, from the app's page). */
export function ApproveRun({ id: run }: { id: string }) {
  const { api } = useApp();
  const read = useRead(() => api.scheduledRun(run), [api, run]);
  return <Asked read={read} answer={(a) => api.answerScheduledRun(run, a)} />;
}
