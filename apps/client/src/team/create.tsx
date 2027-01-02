// src/team/create.tsx -- what is added: a channel of this
// board and a board, by name, and a channel of another company, by its link. A dialog on a wide screen, a full-screen page on a
// phone (a field never sits in a bottom sheet: components/ui/responsive-sheet.tsx). A name is typed the way people type one; what the board takes (lower
// case, no spaces) is shown under the field before anything is sent.

import { useState, type FormEvent, type ReactNode } from "react";

import { Input } from "@clankerlabs/common/ui";
import { Label } from "@clankerlabs/common/ui";
import { ResponsiveSheet, SheetSubmit } from "@/app/responsive-sheet.tsx";
import { Problem } from "@/app/confirmed.tsx";
import { useSubmit } from "@/app/use-submit.ts";
import { CHAT, SHARED } from "@/copy/index.ts";
import { boardNameOf, channelPathOf } from "@/team/workspace.ts";
import { opened, useChat, type Creating } from "../chat/chat-provider.tsx";
import { WhoIsIn, useMyTeams } from "./who-is-in.tsx";

interface NameFormProps {
  testID: string;
  label: string;
  hint: string;
  placeholder: string;
  read: (typed: string) => string | null;
  show: (value: string) => string;
  submitLabel: string;
  onSubmit: (value: string) => Promise<void>;
  children?: ReactNode;
}

function NameForm({
  testID,
  label,
  hint,
  placeholder,
  read,
  show,
  submitLabel,
  onSubmit,
  children,
}: NameFormProps) {
  const [name, setName] = useState("");
  const { busy, error, run } = useSubmit();
  const value = read(name);
  const submit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (value) await run(() => onSubmit(value));
  };
  return (
    <form
      id={`${testID}-form`}
      onSubmit={submit}
      className="flex min-h-0 flex-col gap-4"
      data-testid={testID}
    >
      <div className="flex flex-col gap-1.5">
        <Label htmlFor={`${testID}-name`}>{label}</Label>
        <Input
          id={`${testID}-name`}
          data-testid="new-name"
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder={placeholder}
          autoCapitalize="none"
          autoCorrect="off"
          autoFocus
        />
        <p className="text-xs text-muted-foreground" data-testid="new-hint">
          {name.trim() && value ? show(value) : hint}
        </p>
      </div>
      {children}
      {error ? (
        <p
          className="font-mono text-xs text-destructive"
          data-testid="new-error"
        >
          {error}
        </p>
      ) : null}
      <SheetSubmit
        form={`${testID}-form`}
        testID="new-submit"
        disabled={busy || !value}
      >
        {submitLabel}
      </SheetSubmit>
    </form>
  );
}

function NewBoard({ onCreated }: { onCreated: (board: string) => void }) {
  const { createBoard } = useChat();
  const teams = useMyTeams();
  const [team, setTeam] = useState<string | null>(null);
  return (
    <NameForm
      testID="new-board"
      label={CHAT.boardName}
      hint={CHAT.boardNameHint}
      placeholder="design"
      read={boardNameOf}
      show={(v) => CHAT.willBeNamed(v)}
      submitLabel={CHAT.create}
      onSubmit={async (name) => onCreated((await createBoard(name, team)).name)}
    >
      {teams.length ? (
        <WhoIsIn teams={teams} value={team} onChange={setTeam} />
      ) : null}
    </NameForm>
  );
}

/** A channel of another company's HQ, by the link it sent. */
function AddShared({ onAdded }: { onAdded: (board: string) => void }) {
  const { acceptShare } = useChat();
  const teams = useMyTeams();
  const [team, setTeam] = useState<string | null>(null);
  const [link, setLink] = useState("");
  const { busy, error, run } = useSubmit();
  const submit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    await run(async () => onAdded((await acceptShare(link, team)).name));
  };
  return (
    <form
      id="add-shared-form"
      onSubmit={submit}
      className="flex min-h-0 flex-col gap-4"
    >
      <div className="flex flex-col gap-1.5">
        <Label htmlFor="shared-link">{SHARED.link}</Label>
        <Input
          id="shared-link"
          data-testid="shared-link"
          value={link}
          onChange={(e) => setLink(e.target.value)}
          placeholder="https://"
          autoCapitalize="none"
          autoCorrect="off"
          autoComplete="off"
          autoFocus
        />
      </div>
      {teams.length ? (
        <WhoIsIn teams={teams} value={team} onChange={setTeam} />
      ) : null}
      <Problem text={error} testID="shared-problem" />
      <SheetSubmit
        form="add-shared-form"
        testID="shared-submit"
        disabled={busy || !link.trim()}
      >
        {SHARED.addSubmit}
      </SheetSubmit>
    </form>
  );
}

interface Props {
  kind: Creating;
  onClose: () => void;
  onCreated: (made: { board: string } | { channel: string }) => void;
}

/** `kind` is 'channel', 'board', 'shared' or null (closed). `onCreated({channel})` / `onCreated({board})`. */
export function Create({ kind, onClose, onCreated }: Props) {
  const { actions } = useChat();
  const onOpenChange = (v: boolean) => {
    if (!v) onClose();
  };
  const board = kind === "board";
  const shared = kind === "shared";
  const words = shared
    ? { title: SHARED.addTitle, body: SHARED.addBody }
    : board
      ? { title: CHAT.newBoard, body: CHAT.newBoardBody }
      : { title: CHAT.newChannel, body: CHAT.newChannelBody };
  return (
    <ResponsiveSheet
      form
      open={!!kind}
      onOpenChange={onOpenChange}
      title={words.title}
      description={words.body}
    >
      {shared ? (
        <AddShared onAdded={(added) => onCreated({ board: added })} />
      ) : board ? (
        <NewBoard onCreated={(made) => onCreated({ board: made })} />
      ) : (
        <NameForm
          testID="new-channel"
          label={CHAT.channelName}
          hint={CHAT.channelNameHint}
          placeholder="team"
          read={channelPathOf}
          show={(v) => CHAT.willBeNamed(`#${v}`)}
          submitLabel={CHAT.create}
          onSubmit={async (path) =>
            onCreated({ channel: await opened(actions).createChannel(path) })
          }
        />
      )}
    </ResponsiveSheet>
  );
}
