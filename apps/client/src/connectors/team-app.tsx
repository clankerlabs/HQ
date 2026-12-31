// src/connectors/team-app.tsx -- the first steps of a connector whose service lets people sign in only through an app of the
// team's own (account-page.tsx). A manager makes it once, with as little typing as the service allows (gateway's
// src/team-apps.js), and at GitHub then chooses the projects it may work with:
//
//   button   GitHub makes it: one button here, one there, and nothing is copied (app-made.tsx, app-installed.tsx)
//   file     Google hands over a file, which is chosen here
//   form     Slack's form opens filled in, and two values are copied from it
//   by hand  any other: the address goes there, and two values come back

import { useState, type ChangeEvent, type FormEvent } from "react";
import { ExternalLink } from "lucide-react";

import { Button, Input, Label } from "@clankerlabs/common/ui";
import type {
  AccountConnection,
  AccountMethod,
  SignInSetup,
} from "@/api/answers.ts";
import { Markdown } from "@/chat/markdown.tsx";
import { clientOf } from "@/connectors/client-file.ts";
import { CONNECTORS } from "@/copy/index.ts";
import { useApp } from "../app/app-context.tsx";
import { Problem } from "../app/confirmed.tsx";
import { remember, useGoesOn } from "./connecting-store.ts";
import { Select } from "../app/form-fields-view.tsx";
import { ToCopy } from "../app/to-copy.tsx";
import { useSubmit } from "../app/use-submit.ts";

interface Common {
  /** The integration's name. */
  name: string;
  connection: AccountConnection;
  method: Extract<AccountMethod, { kind: "sign-in" }>;
  setup: SignInSetup;
  /** It is saved: the page reads what is next. */
  onChanged: () => void;
}

/** Goes to `to` with `manifest`, as a form of the page would: GitHub takes it from a browser alone. */
function post(to: string, manifest: unknown) {
  const form = document.createElement("form");
  form.method = "post";
  form.action = to;
  const field = document.createElement("input");
  field.type = "hidden";
  field.name = "manifest";
  field.value = JSON.stringify(manifest);
  form.append(field);
  document.body.append(form);
  form.submit();
}

function WithButton({
  name,
  connection,
  method,
  owners,
}: Common & { owners: readonly string[] }) {
  const { api } = useApp();
  const [owner, setOwner] = useState(owners[0] ?? "");
  const leaving = useSubmit();
  const go = () =>
    leaving.run(async () => {
      const { to, manifest } = await api.makeApp(
        name,
        connection.id,
        method.id,
        owner,
      );
      remember(connection.id, { left: "setup" });
      post(to, manifest);
    });
  return (
    <div className="flex flex-col gap-4" data-testid="app-button">
      <p className="text-sm text-body">
        {CONNECTORS.setupThere(connection.app)}
      </p>
      <p className="text-sm text-body">{CONNECTORS.projectsPick}</p>
      <p className="text-sm text-body">{CONNECTORS.setupApart}</p>
      {owners.length ? (
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="app-owner">{CONNECTORS.owner}</Label>
          <Select id="app-owner" value={owner} onChange={setOwner}>
            {owners.map((o) => (
              <option key={o} value={o}>
                {o}
              </option>
            ))}
            <option value="">{CONNECTORS.ownerMe}</option>
          </Select>
        </div>
      ) : null}
      <Problem text={leaving.error} testID="app-problem" />
      <Button
        className="self-start"
        disabled={leaving.busy}
        onClick={go}
        data-testid="app-make"
      >
        {leaving.busy ? CONNECTORS.opening : CONNECTORS.goOn}
      </Button>
    </div>
  );
}

/** Saves what the service gave the team, and goes on. */
function useSave({
  name,
  connection,
  method,
  onChanged,
}: Omit<Common, "setup">) {
  const { api } = useApp();
  return async (clientId: string, clientSecret: string) => {
    await api.saveSignIn(
      name,
      connection.id,
      method.id,
      clientId,
      clientSecret,
    );
    remember(connection.id, { go: "sign-in" });
    onChanged();
  };
}

const Outside = ({ href, children }: { href: string; children: string }) => (
  <Button asChild variant="secondary" className="self-start">
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      data-testid="app-page"
    >
      {children}
      <ExternalLink />
    </a>
  </Button>
);

function WithFile({
  name,
  connection,
  method,
  setup,
  onChanged,
  page,
}: Common & { page: string }) {
  const save = useSave({ name, connection, method, onChanged });
  const [wrong, setWrong] = useState<string | null>(null);
  const saving = useSubmit();
  const chosen = async (e: ChangeEvent<HTMLInputElement>) => {
    const box = e.target;
    const file = box.files?.[0];
    if (!file) return;
    const read = clientOf(await file.text(), setup.redirectUri);
    box.value = ""; // the same file can be chosen again once it was changed
    setWrong(read.error ?? null);
    if (read.error === undefined)
      void saving.run(() => save(read.clientId, read.clientSecret));
  };
  return (
    <div className="flex flex-col gap-4" data-testid="app-file">
      <p className="text-sm text-body">{CONNECTORS.fileBody(method.label)}</p>
      {setup.guide ? <Markdown text={setup.guide} className="text-sm" /> : null}
      <ToCopy
        title={CONNECTORS.redirect}
        value={setup.redirectUri}
        testID="signin-redirect"
      />
      <Outside href={page}>{CONNECTORS.openMake(method.label)}</Outside>
      <Problem text={wrong ?? saving.error} testID="app-problem" />
      <Button
        asChild
        className="self-start has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring"
      >
        <label
          className={saving.busy ? "pointer-events-none opacity-60" : undefined}
        >
          {saving.busy ? CONNECTORS.opening : CONNECTORS.chooseFile}
          <input
            type="file"
            accept="application/json,.json"
            className="sr-only"
            disabled={saving.busy}
            onChange={chosen}
            data-testid="app-choose"
          />
        </label>
      </Button>
    </div>
  );
}

/** Its id and its secret, typed in. `page`: the service's form, filled in; without one the address is copied there by hand. */
function Typed({
  name,
  connection,
  method,
  setup,
  onChanged,
  page,
}: Common & { page?: string }) {
  const save = useSave({ name, connection, method, onChanged });
  const [id, setId] = useState(setup.clientId);
  const [secret, setSecret] = useState("");
  const saving = useSubmit();
  const submit = (e: FormEvent) => {
    e.preventDefault();
    void saving.run(() => save(id.trim(), secret.trim()));
  };
  return (
    <form
      onSubmit={submit}
      className="flex flex-col gap-4"
      data-testid="signin-setup"
    >
      <p className="text-sm text-body">
        {page
          ? CONNECTORS.formBody(method.label)
          : CONNECTORS.handBody(method.label)}
      </p>
      {page ? (
        <Outside href={page}>{CONNECTORS.openMake(method.label)}</Outside>
      ) : (
        <>
          {setup.guide ? (
            <Markdown text={setup.guide} className="text-sm" />
          ) : null}
          <ToCopy
            title={CONNECTORS.redirect}
            value={setup.redirectUri}
            testID="signin-redirect"
          />
        </>
      )}
      <div className="flex flex-col gap-1.5">
        <Label htmlFor="signin-id">{CONNECTORS.clientId}</Label>
        <Input
          id="signin-id"
          value={id}
          onChange={(e) => setId(e.target.value)}
          autoComplete="off"
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          data-testid="signin-id"
        />
      </div>
      <div className="flex flex-col gap-1.5">
        <Label htmlFor="signin-secret">{CONNECTORS.clientSecret}</Label>
        <Input
          id="signin-secret"
          type="password"
          value={secret}
          onChange={(e) => setSecret(e.target.value)}
          autoComplete="new-password"
          data-testid="signin-secret"
        />
      </div>
      <Problem text={saving.error} testID="signin-setup-problem" />
      <Button
        type="submit"
        className="self-start"
        disabled={saving.busy || !id.trim()}
        data-testid="signin-save"
      >
        {CONNECTORS.saveSetup}
      </Button>
    </form>
  );
}

/** Step 1. `onBack`: it is set up already and is being changed, so there is somewhere to go back to. */
export function TeamSetup({ onBack, ...p }: Common & { onBack?: () => void }) {
  const { making } = p.setup;
  const [typing, setTyping] = useState(false);
  return (
    <div className="flex flex-col gap-4" data-testid="team-setup">
      <p className="text-sm">{CONNECTORS.setupBody(p.connection.app)}</p>
      {typing || !making ? (
        <Typed {...p} />
      ) : making.by === "button" ? (
        <WithButton {...p} owners={making.owners} />
      ) : making.by === "file" ? (
        <WithFile {...p} page={making.page} />
      ) : (
        <Typed {...p} page={making.page} />
      )}
      {making && making.by !== "form" ? (
        <button
          type="button"
          className="link-action self-start"
          onClick={() => setTyping((t) => !t)}
          data-testid="app-other-way"
        >
          {typing ? CONNECTORS.goBack : CONNECTORS.haveOne}
        </button>
      ) : null}
      {onBack ? (
        <button
          type="button"
          className="link-action self-start"
          onClick={onBack}
          data-testid="setup-back"
        >
          {CONNECTORS.goBack}
        </button>
      ) : null}
    </div>
  );
}

const NAMED = 3;

/** Step 2: which projects the agents may work on, chosen at the service. */
export function Projects({
  name,
  connection,
  install,
  goesOn,
  onChanged,
}: Pick<Common, "name" | "connection" | "onChanged"> & {
  install: NonNullable<SignInSetup["install"]>;
  goesOn: boolean;
}) {
  const { api } = useApp();
  const saying = useSubmit();
  const leaving = () =>
    remember(connection.id, { left: "projects", requested: false });
  useGoesOn(connection.id, goesOn, () => {
    leaving();
    globalThis.location.assign(install.page);
  });
  return (
    <div
      className="flex flex-col items-start gap-4"
      data-testid="account-projects"
    >
      <p className="text-sm">{CONNECTORS.projectsBody(connection.app)}</p>
      <p className="text-sm text-body">
        {CONNECTORS.projectsPick}
        {install.projects.length
          ? ` ${CONNECTORS.projectsNamed(install.projects.slice(0, NAMED))}`
          : ""}
      </p>
      <Button asChild>
        <a href={install.page} onClick={leaving} data-testid="projects-choose">
          {CONNECTORS.projects}
        </a>
      </Button>
      <Problem text={saying.error} testID="projects-problem" />
      <button
        type="button"
        className="link-action"
        disabled={saying.busy}
        onClick={async () => {
          if (!(await saying.run(() => api.appInstalled(name, connection.id))))
            return;
          remember(connection.id, { go: "sign-in", requested: false });
          onChanged();
        }}
        data-testid="projects-done"
      >
        {CONNECTORS.projectsDone}
      </button>
    </div>
  );
}
