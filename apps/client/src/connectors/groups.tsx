// src/connectors/groups.tsx -- the groups of people an app can be kept to, made and changed by a manager.

import { useState, type FormEvent } from "react";
import { Plus } from "lucide-react";

import { Button, Input, Label } from "@clankerlabs/common/ui";
import type { Group, Groups as All } from "@/api/answers.ts";
import { CHAT, MANAGE } from "@/copy/index.ts";
import { youPath } from "@/app/places.ts";
import { toggled } from "@/app/form-fields.ts";
import { useApp } from "../app/app-context.tsx";
import { Confirmed, Problem } from "../app/confirmed.tsx";
import { CheckRow } from "../app/form-fields-view.tsx";
import { Page, Screen, Section, Unread } from "../app/screen.tsx";
import { useRead } from "../app/use-read.ts";
import { useSubmit } from "../app/use-submit.ts";

interface Common {
  integration: string;
  people: All["people"];
  /** It took: read them again. */
  onDone: () => void;
}

/** One group being made or changed. */
function GroupForm({
  integration,
  people,
  group,
  onDone,
  onCancel,
}: Common & { group: Group | null; onCancel: () => void }) {
  const { api } = useApp();
  const [name, setName] = useState(group?.name ?? "");
  const [chosen, setChosen] = useState<readonly string[]>(group?.people ?? []);
  const saving = useSubmit();
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (
      await saving.run(() =>
        api.saveGroup(integration, {
          ...(group ? { id: group.id, revision: group.revision } : {}),
          name: name.trim(),
          people: chosen,
        }),
      )
    )
      onDone();
  };
  return (
    <form
      onSubmit={submit}
      className="flex flex-col gap-4"
      data-testid="group-form"
    >
      <div className="flex flex-col gap-1.5">
        <Label htmlFor="group-name">{MANAGE.groupName}</Label>
        <Input
          id="group-name"
          value={name}
          onChange={(e) => setName(e.target.value)}
          autoComplete="off"
          data-testid="group-name"
        />
      </div>
      <fieldset className="flex flex-col">
        <legend className="text-sm font-medium">{MANAGE.people}</legend>
        {people.map((p) => (
          <CheckRow
            key={p.id}
            testID={`group-person-${p.id}`}
            label={p.name}
            on={chosen.includes(p.id)}
            onFlip={(yes) => setChosen(toggled(chosen, p.id, yes))}
          />
        ))}
      </fieldset>
      <Problem text={saving.error} testID="group-problem" />
      <div className="flex gap-2">
        <Button
          type="submit"
          disabled={saving.busy || !name.trim()}
          data-testid="group-save"
        >
          {saving.busy ? MANAGE.saving : MANAGE.save}
        </Button>
        <Button
          type="button"
          variant="ghost"
          disabled={saving.busy}
          onClick={onCancel}
        >
          {CHAT.cancel}
        </Button>
      </div>
    </form>
  );
}

/** `/manage/<integration>/groups`. */
export function Groups({ integration }: { integration: string }) {
  const { api } = useApp();
  const read = useRead(() => api.groups(integration), [api, integration]);
  // The group whose form is open, or a new one.
  const [editing, setEditing] = useState<{ id: string | null } | null>(null);
  const all = read.data;
  const done = () => {
    setEditing(null);
    read.again();
  };
  const common = { integration, people: all?.people ?? [], onDone: done };
  return (
    <Screen
      title={MANAGE.groups}
      back={youPath("connectors")}
      deep
      testID="groups"
    >
      {all === null ? (
        <Unread read={read} />
      ) : (
        <Page narrow>
          <p className="text-sm text-body">{MANAGE.groupsBody}</p>
          {all.groups.map((g) => (
            <Section key={g.id} title={g.name} testID={`group-${g.id}`}>
              {editing?.id === g.id ? (
                <GroupForm
                  {...common}
                  group={g}
                  onCancel={() => setEditing(null)}
                />
              ) : (
                <>
                  <p className="text-sm text-subtle-foreground">
                    {MANAGE.peopleIn(g.people.length)}
                  </p>
                  <div className="flex flex-wrap items-start gap-2">
                    <Button
                      variant="outline"
                      onClick={() => setEditing({ id: g.id })}
                      data-testid={`group-edit-${g.id}`}
                    >
                      {MANAGE.editGroup}
                    </Button>
                    <Confirmed
                      variant="ghost"
                      label={MANAGE.removeGroup}
                      body={MANAGE.removeGroupBody(g.name)}
                      testID={`group-remove-${g.id}`}
                      onConfirm={async () => {
                        await api.removeGroup(integration, g.id);
                        read.again();
                      }}
                    />
                  </div>
                </>
              )}
            </Section>
          ))}
          {editing?.id === null ? (
            <Section title={MANAGE.newGroup}>
              <GroupForm
                {...common}
                group={null}
                onCancel={() => setEditing(null)}
              />
            </Section>
          ) : (
            <Button
              className="self-start"
              onClick={() => setEditing({ id: null })}
              data-testid="group-new"
            >
              <Plus />
              {MANAGE.newGroup}
            </Button>
          )}
        </Page>
      )}
    </Screen>
  );
}
