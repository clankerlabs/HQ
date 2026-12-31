// src/app/confirmed.tsx -- one action that asks first (src/app/confirm-lifecycle.ts): a tap shows what will
// happen, Yes does it, and when it did not take the reason stands there with Yes and Cancel.

import { useCallback, useState, type ComponentProps } from "react";

import { Button } from "@clankerlabs/common/ui";
import { confirmation } from "@/app/confirm-lifecycle.ts";
import { CHAT, SHARING } from "@/copy/index.ts";
import { messageOf } from "@/api/failure.ts";
import { useLifecycle } from "./use-lifecycle.ts";

/** What was refused, in words, under the control it is about. */
export function Problem({
  text,
  testID,
}: {
  text: string | null;
  testID: string;
}) {
  return text ? (
    <p
      role="alert"
      className="border-l-2 border-destructive py-1 pl-3 text-xs text-destructive"
      data-testid={testID}
    >
      {text}
    </p>
  ) : null;
}

export function useConfirm(act: () => Promise<unknown>) {
  const [state, send] = useLifecycle(confirmation);
  const [why, setWhy] = useState("");
  const confirm = useCallback(async () => {
    if (!send("confirm").ok) return;
    try {
      await act();
    } catch (e) {
      setWhy(messageOf(e));
      send("refused");
      return;
    }
    send("done");
  }, [act, send]);
  return {
    open: state !== "closed",
    busy: state === "working",
    error: state === "failed" ? why : null,
    ask: () => void send("ask"),
    cancel: () => void send("cancel"),
    confirm,
  };
}

interface Props {
  label: string;
  body: string;
  testID: string;
  /** Does it, and throws when it did not take. */
  onConfirm: () => Promise<unknown>;
  variant?: ComponentProps<typeof Button>["variant"];
}

export function Confirmed({
  label,
  body,
  testID,
  onConfirm,
  variant = "secondary",
}: Props) {
  const c = useConfirm(onConfirm);
  if (!c.open)
    return (
      <Button
        variant={variant}
        onClick={c.ask}
        data-testid={testID}
        className="self-start"
      >
        {label}
      </Button>
    );
  return (
    <div className="flex flex-col gap-2" data-testid={`${testID}-ask`}>
      <p className="text-sm text-body">{body}</p>
      <span className="flex gap-2">
        <Button
          onClick={c.confirm}
          disabled={c.busy}
          data-testid={`${testID}-yes`}
        >
          {SHARING.confirm}
        </Button>
        <Button variant="ghost" onClick={c.cancel} disabled={c.busy}>
          {CHAT.cancel}
        </Button>
      </span>
      <Problem text={c.error} testID={`${testID}-problem`} />
    </div>
  );
}
