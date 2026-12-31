// src/connectors/app-code.tsx -- the code of an app: read it, change a file, go back to an earlier version. A file that is
// saved is put to use when it builds; when it does not, the reason stands here and the app keeps the version before.

import { useState } from "react";

import { Button, Label, Textarea } from "@clankerlabs/common/ui";
import type { AppCode as Code } from "@/api/answers.ts";
import { CONNECTORS, CHAT, MANAGE } from "@/copy/index.ts";
import { managePath } from "@/app/places.ts";
import { ago } from "@/team/workspace.ts";
import { useApp } from "../app/app-context.tsx";
import { Confirmed, Problem } from "../app/confirmed.tsx";
import { Select } from "../app/form-fields-view.tsx";
import { useNow } from "../app/hooks.ts";
import { Page, Screen, Section, Unread } from "../app/screen.tsx";
import { useRead } from "../app/use-read.ts";
import { useSubmit } from "../app/use-submit.ts";

const TICK_MS = 30_000;
const EDITOR = "code-file";

interface At {
  integration: string;
  app: string;
  code: Code;
  onChanged: (code: Code) => void;
}

function Editor({ integration, app, code, onChanged }: At) {
  const { api } = useApp();
  const [path, setPath] = useState(
    code.files.find((f) => f.text !== null)?.path ?? code.files[0]?.path ?? "",
  );
  // What is typed over the file that is open; null while it is as it was read.
  const [draft, setDraft] = useState<string | null>(null);
  // What came of the last save: null until there is one, and `problem` why it is not in use.
  const [saved, setSaved] = useState<{
    live: boolean;
    problem?: string;
  } | null>(null);
  const saving = useSubmit();
  const text = code.files.find((f) => f.path === path)?.text ?? null;
  const save = () =>
    saving.run(async () => {
      if (draft === null) return;
      const r = await api.saveCode(integration, app, {
        revision: code.revision,
        path,
        content: draft,
      });
      setSaved(r);
      setDraft(null);
      onChanged(r.code);
    });
  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-col gap-1.5">
        <Label htmlFor="code-path">{MANAGE.file}</Label>
        <Select
          id="code-path"
          value={path}
          disabled={draft !== null}
          onChange={setPath}
        >
          {code.files.map((f) => (
            <option key={f.path} value={f.path}>
              {f.path}
            </option>
          ))}
        </Select>
      </div>
      {text === null ? (
        <p className="text-sm text-subtle-foreground">{MANAGE.notText}</p>
      ) : (
        <Textarea
          id={EDITOR}
          aria-label={path}
          className="min-h-[50vh] font-mono text-base sm:text-xs"
          value={draft ?? text}
          readOnly={!code.canEdit}
          onChange={(e) => {
            setDraft(e.target.value === text ? null : e.target.value);
            setSaved(null);
          }}
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          wrap="off"
          data-testid={EDITOR}
        />
      )}
      {code.canEdit ? null : (
        <p className="text-xs text-subtle-foreground">{MANAGE.readOnly}</p>
      )}
      <Problem text={saving.error} testID="code-problem" />
      {saved?.live ? (
        <p
          className="text-sm text-success"
          role="status"
          data-testid="code-live"
        >
          {MANAGE.savedLive}
        </p>
      ) : null}
      {saved && !saved.live ? (
        <div
          className="flex flex-col gap-2 border-l-2 border-destructive pl-3"
          role="alert"
          data-testid="code-not-built"
        >
          <p className="text-sm text-destructive">{MANAGE.savedNot}</p>
          <pre className="overflow-x-auto font-mono text-xs whitespace-pre-wrap [overflow-wrap:anywhere]">
            {saved.problem}
          </pre>
        </div>
      ) : null}
      {draft !== null ? (
        <div className="flex flex-wrap items-start gap-2">
          <Button disabled={saving.busy} onClick={save} data-testid="code-save">
            {saving.busy ? MANAGE.saving : MANAGE.saveCode}
          </Button>
          <Confirmed
            variant="ghost"
            label={CHAT.cancel}
            body={MANAGE.leave}
            testID="code-cancel"
            onConfirm={async () => {
              setDraft(null);
            }}
          />
        </div>
      ) : null}
    </div>
  );
}

function Versions({ integration, app, code, onChanged }: At) {
  const { api } = useApp();
  const now = useNow(TICK_MS);
  const picking = useSubmit();
  return (
    <Section title={MANAGE.versions} testID="code-versions">
      <ul className="flex flex-col gap-2">
        {code.versions.map((v) => (
          <li
            key={v.id}
            className="flex min-h-11 items-center gap-3"
            data-testid={`version-${v.id}`}
            data-live={v.live ? "yes" : "no"}
          >
            <span className="min-w-0 flex-1 text-sm">
              {v.at ? ago(now, Date.parse(v.at)) : v.id}
            </span>
            {v.live ? (
              <span className="text-xs text-success">{MANAGE.inUse}</span>
            ) : code.canEdit ? (
              <Button
                variant="outline"
                size="sm"
                disabled={picking.busy}
                onClick={() =>
                  picking.run(async () =>
                    onChanged(await api.pickVersion(integration, app, v.id)),
                  )
                }
              >
                {MANAGE.useThis}
              </Button>
            ) : null}
          </li>
        ))}
      </ul>
      <Problem text={picking.error} testID="version-problem" />
    </Section>
  );
}

/** `/manage/<integration>/apps/<app>/code`. */
export function AppCode({
  integration,
  app,
}: {
  integration: string;
  app: string;
}) {
  const { api } = useApp();
  const read = useRead(
    () => api.appCode(integration, app),
    [api, integration, app],
  );
  const [changed, setChanged] = useState<Code | null>(null);
  const code = changed ?? read.data;
  return (
    <Screen
      title={MANAGE.code}
      back={managePath(integration, `apps/${app}`)}
      deep
      testID="app-code"
    >
      {code === null ? (
        <Unread read={read} />
      ) : (
        <Page>
          {code.files.length ? (
            <Editor
              integration={integration}
              app={app}
              code={code}
              onChanged={setChanged}
            />
          ) : (
            <p className="text-sm">{CONNECTORS.none}</p>
          )}
          {code.versions.length > 1 ? (
            <Versions
              integration={integration}
              app={app}
              code={code}
              onChanged={setChanged}
            />
          ) : null}
        </Page>
      )}
    </Screen>
  );
}
