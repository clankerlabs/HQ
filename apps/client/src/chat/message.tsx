// src/chat/message.tsx -- one message. In a conversation what I wrote is a bubble on
// the right and an answer is plain text across the column; who wrote is said only
// where it could be somebody else (`plain` off, or a third person). In a channel each
// row is a thread's first message with its author, and what is under it: how the
// answer there stands, and how many replies.
//
// Acting on a message: on a pointer, a toolbar on hover (react, reply, copy,
// edit, edit and resend, delete); on a touch screen, a long press opens the
// same actions in a drawer from the bottom.

import {
  useEffect,
  useRef,
  useState,
  type MouseEvent,
  type PointerEvent,
} from "react";
import {
  Copy,
  CornerUpLeft,
  FaceSlightlySmilingPlus,
  FileText,
  LoaderCircle,
  MessageSquareReply,
  Pencil,
  Trash,
} from "lucide-react";
import type { LucideIcon } from "lucide-react";

import { Button } from "@clankerlabs/common/ui";
import {
  Drawer,
  DrawerContent,
  DrawerTitle,
  DrawerDescription,
} from "@clankerlabs/common/ui";
import { toast } from "sonner";
import { cn } from "@clankerlabs/common/ui";
import { useBottomSheet, useCopy } from "@/app/hooks.ts";
import { useMedia } from "@clankerlabs/common/react";
import * as store from "@/chat/chat-store.ts";
import {
  REACTIONS,
  clock,
  emojiOf,
  firstLine,
  reactionsOf,
  when,
} from "@/chat/chat-view.ts";
import { plural } from "@/team/workspace.ts";
import { CHAT } from "@/copy/index.ts";
import { opened, useChat } from "./chat-provider.tsx";
import { Markdown } from "./markdown.tsx";
import { NameOf, Who, stateOf } from "./identity.tsx";
import { AskRow, Run, ThreadRun } from "./run.tsx";
import { Files } from "./files.tsx";
import { DeleteMessage, useDelete } from "./delete-message.tsx";
import { Editor } from "./editor.tsx";
import type { Message as BoardMessage } from "@/api/answers.ts";
import type { PendingPost, ThreadRow } from "@/chat/chat-store.ts";

/** What a thread's first message shows under it, in a channel. */
type ThreadSummary = Pick<ThreadRow, "replies" | "last" | "run">;

const LONG_PRESS_MS = 450;
// A finger that moves further than this while pressing is scrolling, not pressing.
const PRESS_SLOP_PX = 10;

function Reactions({
  m,
  actor,
  onReact,
}: {
  m: BoardMessage;
  actor: string | null | undefined;
  onReact: (name: string) => void;
}) {
  const list = reactionsOf(m);
  if (!list.length) return null;
  return (
    <div className="flex flex-wrap gap-1">
      {list.map((r) => {
        const mine = !!actor && r.actors.includes(actor);
        const who = r.actors.map(store.handleOfActor).join(", ");
        return (
          <button
            type="button"
            key={r.name}
            data-testid={`reaction-${r.name}`}
            onClick={() => onReact(r.name)}
            title={who}
            aria-label={`${r.emoji} ${who}`}
            className={cn(
              "flex h-7 items-center gap-1 rounded-(--radius-control) border px-1.5 font-mono text-xs transition-colors pointer-coarse:h-11 pointer-coarse:min-w-11 pointer-coarse:justify-center",
              mine
                ? "border-primary/70 bg-primary/10"
                : "border-border hover:bg-accent",
            )}
          >
            <span>{r.emoji}</span>{" "}
            <span className="tabular-nums">{r.actors.length}</span>
          </button>
        );
      })}
    </div>
  );
}

// What can be done to a message, once for both surfaces: the toolbar on a
// pointer and the drawer on a touch screen draw the same list (reacting is
// each surface's own row of emoji, above it).
interface ActionProps {
  m: BoardMessage;
  mine: boolean;
  inThread?: boolean;
  onThread?: () => void;
  onEdit: () => void;
  onResend: () => void;
  onDelete: () => void;
}

interface MessageAction {
  id: string;
  label: string;
  icon: LucideIcon;
  run: () => unknown;
  danger?: boolean;
}

function useMessageActions({
  m,
  mine,
  inThread,
  onThread,
  onEdit,
  onResend,
  onDelete,
}: ActionProps): MessageAction[] {
  const [, copy] = useCopy();
  const list: (MessageAction | false | "" | undefined)[] = [
    !inThread && {
      id: "thread",
      label: CHAT.reply,
      icon: MessageSquareReply,
      run: () => onThread?.(),
    },
    m.text && {
      id: "copy",
      label: CHAT.copyText,
      icon: Copy,
      run: () =>
        copy(m.text).then((ok) => toast(ok ? CHAT.copied : CHAT.copyFailed)),
    },
    mine && { id: "edit", label: CHAT.edit, icon: Pencil, run: onEdit },
    mine && {
      id: "resend",
      label: CHAT.editResend,
      icon: CornerUpLeft,
      run: onResend,
    },
    mine && {
      id: "delete",
      label: CHAT.delete,
      icon: Trash,
      run: onDelete,
      danger: true,
    },
  ];
  return list.filter((a): a is MessageAction => !!a);
}

function Toolbar(props: ActionProps) {
  const { m } = props;
  const { actions } = useChat();
  const [picking, setPicking] = useState(false);
  const list = useMessageActions(props);
  const btn = (
    testID: string,
    label: string,
    Icon: LucideIcon,
    onClick: () => unknown,
    danger?: boolean,
  ) => (
    <Button
      key={testID}
      type="button"
      size="icon-sm"
      variant="ghost"
      onClick={onClick}
      data-testid={testID}
      aria-label={label}
      title={label}
      className={cn(
        "size-8",
        danger && "text-destructive hover:text-destructive",
      )}
    >
      <Icon />
    </Button>
  );
  return (
    <div className="absolute -top-4 right-3 z-10 flex items-center overflow-clip rounded-(--radius-control) border border-border bg-popover">
      {picking
        ? REACTIONS.map((name) => (
            <button
              key={name}
              type="button"
              data-testid={`react-${name}`}
              aria-label={name}
              className="size-8 text-base hover:bg-accent"
              onClick={() => {
                setPicking(false);
                opened(actions)
                  .react(m, name)
                  .catch(() => {});
              }}
            >
              {emojiOf(name)}
            </button>
          ))
        : [
            btn("act-react", CHAT.react, FaceSlightlySmilingPlus, () =>
              setPicking(true),
            ),
            ...list.map((a) =>
              btn(`act-${a.id}`, a.label, a.icon, a.run, a.danger),
            ),
          ]}
    </div>
  );
}

// The sheet opens under the finger that is still pressing: the lift that ends
// the press must not count as a tap on whatever row it landed on. Rows take
// taps once that finger is up (or, for a press that never reports it, after a while).
function useArmedAfterRelease() {
  const [armed, setArmed] = useState(false);
  useEffect(() => {
    let t: ReturnType<typeof setTimeout> | undefined;
    const arm = () => {
      clearTimeout(t);
      t = setTimeout(() => setArmed(true), 150);
    };
    const events = ["pointerup", "pointercancel", "touchend", "touchcancel"];
    for (const e of events)
      window.addEventListener(e, arm, { once: true, capture: true });
    const fallback = setTimeout(() => setArmed(true), 2500);
    return () => {
      for (const e of events)
        window.removeEventListener(e, arm, { capture: true });
      clearTimeout(t);
      clearTimeout(fallback);
    };
  }, []);
  return armed;
}

function TouchActions(
  props: ActionProps & { open: boolean; onOpenChange: (open: boolean) => void },
) {
  const { m, open, onOpenChange } = props;
  const { actions } = useChat();
  const list = useMessageActions(props);
  const armed = useArmedAfterRelease();
  const close = () => onOpenChange(false);
  useBottomSheet(open);
  return (
    <Drawer open={open} onOpenChange={onOpenChange}>
      <DrawerContent data-testid="msg-actions">
        <DrawerTitle className="sr-only">{CHAT.react}</DrawerTitle>
        <DrawerDescription className="sr-only">
          {String(m.text || "").slice(0, 80)}
        </DrawerDescription>
        <div className="flex justify-around border-b border-border px-4 pt-3 pb-3">
          {REACTIONS.map((name) => (
            <button
              key={name}
              type="button"
              aria-label={name}
              className="size-11 rounded-(--radius-control) border border-border text-xl active:bg-accent"
              onClick={() => {
                if (!armed) return;
                close();
                opened(actions)
                  .react(m, name)
                  .catch(() => {});
              }}
            >
              {emojiOf(name)}
            </button>
          ))}
        </div>
        <div className="flex flex-col pb-2">
          {list.map((a) => (
            <button
              key={a.id}
              type="button"
              data-testid={`touch-${a.id}`}
              onClick={() => {
                if (!armed) return;
                close();
                a.run();
              }}
              className={cn(
                "flex h-12 items-center gap-3 border-b border-border px-4 text-left text-[15px] active:bg-accent",
                a.danger && "text-destructive",
              )}
            >
              <a.icon className="size-4" />
              {a.label}
            </button>
          ))}
        </div>
      </DrawerContent>
    </Drawer>
  );
}

/**
 * `thread`, in a channel: what is under this first message ({replies, last, run}).
 * `stamp` is how its time reads ("09:05", or with the day where rows stand alone).
 */
interface Props {
  m: BoardMessage;
  head?: boolean;
  me: string | null;
  onThread?: () => void;
  inThread?: boolean;
  /** My own conversation with my agent: nobody has to be told who is speaking. */
  plain?: boolean;
  thread?: ThreadSummary | null;
}

export function Message({
  m,
  head,
  me,
  onThread,
  inThread,
  plain: ours = false,
  thread = null,
}: Props) {
  const { actions, state, setCompose } = useChat();
  // The hover toolbar is for a pointer that can hover; a finger long-presses.
  const canHover = useMedia("(hover: hover)");
  const coarse = useMedia("(pointer: coarse)");
  const [hover, setHover] = useState(false);
  const [touchOpen, setTouchOpen] = useState(false);
  const [editing, setEditing] = useState(false);
  const press = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const origin = useRef<{ x: number; y: number } | null>(null);
  // A run or a question is a card only from an agent the workspace lists: the same labels from a board's
  // own frontend (or anyone's profile that is no agent) are an ordinary message, with no buttons and no field.
  const agentMade = store.isKnownAgent(state, m);
  const run = agentMade && store.isRun(m);
  const ask = agentMade && !run && store.isAsk(m);
  const who = store.authorOf(m);
  const own = store.isMine(state, m);
  const agent = store.isAgent(who);
  const plain = !run && !ask;
  const actionable = !m.deleted && !editing;
  const handle = state.me && state.me.handle;

  const pointer = {
    onPointerEnter: (e: PointerEvent) => {
      if (e.pointerType === "mouse" && canHover) setHover(true);
    },
    onPointerLeave: (e: PointerEvent) => {
      if (e.pointerType === "mouse") setHover(false);
    },
    onPointerDown: (e: PointerEvent) => {
      if (e.pointerType === "mouse" || !actionable) return;
      clearTimeout(press.current);
      origin.current = { x: e.clientX, y: e.clientY };
      press.current = setTimeout(() => setTouchOpen(true), LONG_PRESS_MS);
    },
    onPointerUp: () => clearTimeout(press.current),
    onPointerCancel: () => clearTimeout(press.current),
    // A finger always moves a little; only a real drag (a scroll) cancels the press.
    onPointerMove: (e: PointerEvent) => {
      const o = origin.current;
      if (o && Math.hypot(e.clientX - o.x, e.clientY - o.y) > PRESS_SLOP_PX)
        clearTimeout(press.current);
    },
    // Some touch browsers turn a long press into a context menu: it is the same press.
    onContextMenu: (e: MouseEvent) => {
      if (!coarse || !actionable) return;
      e.preventDefault();
      clearTimeout(press.current);
      setTouchOpen(true);
    },
  };

  const startEdit = () => {
    setEditing(true);
    setHover(false);
  };
  // Edit and resend: the message goes FIRST, and only once it is gone is its text put back in the
  // composer it came from. A delete that fails leaves the message where it is and the composer
  // alone (the other way round, the text came back beside a message that never left).
  const del = useDelete(m);
  const resend = async () => {
    setHover(false);
    try {
      await opened(actions).remove(m);
    } catch {
      return; // said once in a toast
    }
    setCompose({
      channel: m.channel,
      re: m.re || null,
      text: m.text,
      nonce: Date.now(),
    });
  };

  const body = m.deleted ? (
    <p className="text-sm text-muted-foreground italic">{CHAT.deleted}</p>
  ) : editing ? (
    <Editor m={m} onDone={() => setEditing(false)} />
  ) : run ? (
    <Run m={m} />
  ) : ask ? (
    <AskRow m={m} />
  ) : m.text ? (
    <Markdown text={m.text} me={handle} testID="msg-body" />
  ) : null;

  const acts = {
    m,
    mine: own && plain,
    inThread,
    onThread,
    onEdit: startEdit,
    onResend: resend,
    onDelete: del.ask,
  };
  const bubble = !!inThread && own && plain;
  // Who speaks: not me in a bubble, and not my agent in my own conversation with it.
  const named =
    !bubble &&
    !(
      ours &&
      agent &&
      store.ownerOf(who).toLowerCase() === String(me || "").toLowerCase()
    );
  return (
    <div
      {...pointer}
      data-testid="message"
      data-id={m.id}
      title={named ? undefined : when(m.createdAt, Date.now())}
      className={cn(
        "group relative flex gap-3 px-4",
        head ? "mt-2 pt-2" : "pt-0.5",
        "pb-0.5",
        bubble && "justify-end",
        hover && !bubble && "bg-accent/40",
        // A press selects nothing and shows no callout: the actions are the long press's answer.
        "pointer-coarse:[-webkit-touch-callout:none] pointer-coarse:select-none",
      )}
    >
      {named ? (
        <div className="w-9 shrink-0">
          {head ? <Who id={who} status={stateOf(state, who)} /> : null}
        </div>
      ) : null}
      <div
        className={cn(
          "flex min-w-0 flex-col gap-1",
          bubble ? cn("max-w-[85%] items-end", editing && "w-full") : "flex-1",
        )}
      >
        {head && named ? (
          <div className="flex items-baseline gap-2 text-xs">
            {own ? (
              <span className="text-[13px] font-semibold">{CHAT.you}</span>
            ) : (
              <NameOf id={who} me={me} className="text-[13px]" />
            )}
            <time className="meta text-muted-foreground" dateTime={m.createdAt}>
              {thread ? when(m.createdAt, Date.now()) : clock(m.createdAt)}
            </time>
          </div>
        ) : null}
        {body ? (
          <div
            className={cn(
              "max-w-full",
              bubble &&
                !editing &&
                "rounded-(--radius-panel) bg-secondary px-3 py-2",
              editing && "w-full",
            )}
          >
            {body}
            {m.editedAt && !m.deleted && !editing && plain ? (
              <span
                className="mt-0.5 block text-xs text-muted-foreground"
                data-testid="msg-edited"
              >
                {CHAT.edited}
              </span>
            ) : null}
          </div>
        ) : null}
        {!m.deleted && plain ? <Files files={m.attachments} /> : null}
        {m.labels?.copy === "new" && !m.deleted ? (
          <span
            className="text-xs text-muted-foreground"
            data-testid="msg-copy"
          >
            {CHAT.inCopy}
          </span>
        ) : null}
        {!m.deleted ? (
          <Reactions
            m={m}
            actor={state.me && state.me.actor}
            onReact={(name) =>
              opened(actions)
                .react(m, name)
                .catch(() => {})
            }
          />
        ) : null}
        {thread && thread.run ? (
          <ThreadRun run={thread.run} onThread={onThread} />
        ) : null}
        {thread && thread.replies ? (
          <button
            type="button"
            onClick={onThread}
            data-testid={`replies-${m.id}`}
            className="tap-row flex max-w-full items-center self-start text-[13px] font-medium text-muted-foreground hover:text-foreground"
          >
            <span className="truncate">
              {plural(thread.replies, "reply", "replies")}
              {thread.last && !thread.last.deleted && !store.isRun(thread.last)
                ? ` · ${store.nameOf(state, store.authorOf(thread.last))}${thread.last.text ? `: ${firstLine(thread.last.text).slice(0, 80)}` : ""}`
                : ""}
            </span>
          </button>
        ) : null}
      </div>
      {hover && actionable ? <Toolbar {...acts} /> : null}
      {actionable && touchOpen ? (
        <TouchActions {...acts} open={touchOpen} onOpenChange={setTouchOpen} />
      ) : null}
      {own && plain ? <DeleteMessage del={del} /> : null}
    </div>
  );
}

/**
 * A post of mine on its way, one of three states (src/chat/outbox-lifecycle.ts): going (a spinner), without
 * an answer yet (it may have landed: the board's own copy replaces this row when it shows up), or
 * refused. The last two offer Retry, which sends the same post again under the same key, and Discard.
 * `onLanded` hears of the message a Retry sent.
 */
export function Pending({
  p,
  onLanded,
}: {
  p: PendingPost;
  onLanded?: (sent: Promise<BoardMessage | null>) => void;
}) {
  const { actions, state } = useChat();
  const handle = state.me && state.me.handle;
  return (
    <div
      data-testid="msg-pending"
      data-state={p.state}
      className="mt-2 flex justify-end px-4 pt-2 pb-0.5"
    >
      <div className="flex max-w-[85%] min-w-0 flex-col items-end gap-1">
        {p.state === "sending" ? (
          <LoaderCircle
            className="size-3 animate-spin text-muted-foreground"
            aria-hidden
          />
        ) : null}
        {p.text ? (
          <div className="max-w-full rounded-(--radius-panel) bg-secondary px-3 py-2">
            <Markdown text={p.text} me={handle} muted />
          </div>
        ) : null}
        {(p.attachments || []).map((f) => (
          <span
            key={f.id}
            className="flex max-w-sm items-center gap-2 rounded-(--radius-control) border border-border px-2 py-1.5 font-mono text-xs opacity-60"
          >
            <FileText className="size-4 shrink-0 text-muted-foreground" />
            <span className="truncate">{f.name}</span>
          </span>
        ))}
        {p.state === "unknown" || p.state === "failed" ? (
          <div
            className={cn(
              "flex flex-wrap items-center gap-2 text-xs",
              p.state === "failed" ? "text-destructive" : "text-warning",
            )}
            data-testid={p.state === "failed" ? "send-failed" : "send-unknown"}
          >
            <span>
              {p.state === "failed"
                ? `${CHAT.notSent} ${p.failed}`
                : CHAT.sendUnknown}
            </span>
            <Button
              size="sm"
              variant="outline"
              data-testid="send-retry"
              onClick={() => {
                const sent = opened(actions).retry(p);
                onLanded?.(sent);
              }}
              className="pointer-coarse:h-11"
            >
              {CHAT.retry}
            </Button>
            <Button
              size="sm"
              variant="ghost"
              onClick={() => opened(actions).discard(p)}
              className="pointer-coarse:h-11"
            >
              {CHAT.discard}
            </Button>
          </div>
        ) : null}
      </div>
    </div>
  );
}
