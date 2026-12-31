// src/team/create.tsx -- the two things made by name: a channel of this
// board, and a board. A dialog on a wide screen, a full-screen page on a
// phone (a field never sits in a bottom sheet: components/ui/responsive-sheet.tsx). A name is typed the way people type one; what the board takes (lower
// case, no spaces) is shown under the field before anything is sent.

import { useState, type FormEvent } from "react";

import { Input } from "@clankerlabs/common/ui";
import { Label } from "@clankerlabs/common/ui";
import { ResponsiveSheet, SheetSubmit } from "@/app/responsive-sheet.tsx";
import { useSubmit } from "@/app/use-submit.ts";
import { CHAT } from "@/copy/index.ts";
import { boardNameOf, channelPathOf } from "@/team/workspace.ts";
import { opened, useChat, type Creating } from "../chat/chat-provider.tsx";

interface NameFormProps {
  testID: string;
  label: string;
  hint: string;
  placeholder: string;
  read: (typed: string) => string | null;
  show: (value: string) => string;
  submitLabel: string;
  onSubmit: (value: string) => Promise<void>;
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

interface Props {
  kind: Creating;
  onClose: () => void;
  onCreated: (made: { board: string } | { channel: string }) => void;
}

/** `kind` is 'channel', 'board' or null (closed). `onCreated({channel})` / `onCreated({board})`. */
export function Create({ kind, onClose, onCreated }: Props) {
  const { actions, createBoard } = useChat();
  const onOpenChange = (v: boolean) => {
    if (!v) onClose();
  };
  const board = kind === "board";
  return (
    <ResponsiveSheet
      form
      open={!!kind}
      onOpenChange={onOpenChange}
      title={board ? CHAT.newBoard : CHAT.newChannel}
      description={board ? CHAT.newBoardBody : CHAT.newChannelBody}
    >
      {board ? (
        <NameForm
          testID="new-board"
          label={CHAT.boardName}
          hint={CHAT.boardNameHint}
          placeholder="design"
          read={boardNameOf}
          show={(v) => CHAT.willBeNamed(v)}
          submitLabel={CHAT.create}
          onSubmit={async (name) =>
            onCreated({ board: (await createBoard(name)).name })
          }
        />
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
