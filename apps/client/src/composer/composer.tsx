// src/composer/composer.tsx -- writing a message: a new thread in a channel, or
// (`re`) a reply in a thread. On a keyboard Enter sends and Shift+Enter is a
// new line; on a phone Enter is a new line and the send button sends. @ opens
// who can be mentioned (people first, then agents); in MY agent's own channel,
// / opens its commands (`/new`, `/stop`, `/status`, `/select`, `/help`). What
// you were writing waits for you when you come back, and "edit and resend"
// puts a message back here.
// Files: the clip, a paste or a drop uploads them at once; the message is sent
// when every one is in. Voice (src/composer/microphone.ts): the mic records a voice
// note, added like a file, and what was said (where the browser can tell) is
// put in the message's text; dictation types what you say.

import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ClipboardEvent,
  type DragEvent,
  type KeyboardEvent,
  type SyntheticEvent,
} from "react";
import {
  ArrowUp,
  AudioLines,
  Bot,
  Check,
  ChevronDown,
  FileText,
  ImagePlus,
  LoaderCircle,
  Mic,
  Paperclip,
  Play,
  Plus,
  Square,
  User,
  X,
} from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { toast } from "sonner";

import { Button } from "@clankerlabs/common/ui";
import {
  Drawer,
  DrawerContent,
  DrawerDescription,
  DrawerTitle,
} from "@clankerlabs/common/ui";
import { cn } from "@clankerlabs/common/ui";
import * as store from "@/chat/chat-store.ts";
import {
  mentionAt,
  mentionCandidates,
  applyMention,
} from "@/chat/chat-view.ts";
import {
  addChip,
  chipEvent,
  clearChips,
  getChips,
  moveChips,
  readyAttachments,
  subscribeChips,
  type Chip,
  type NewChip,
} from "@/composer/chips.ts";
import { composeExpiresIn, composeFor } from "@/composer/compose.ts";
import { CHAT, HOME } from "@/copy/index.ts";
import { friendly } from "@/app/errors.ts";
import { clearDraft, getDraft, setDraft } from "@/composer/drafts.ts";
import { youPath } from "@/app/places.ts";
import {
  createDictation,
  createRecorder,
  type DictationControl,
  type RecorderControl,
} from "@/composer/voice-control.ts";
import { useApp } from "@/app/app-context.tsx";
import { useBottomSheet, useNarrow } from "@/app/hooks.ts";
import { useMedia } from "@clankerlabs/common/react";
import { opened, useChat } from "../chat/chat-provider.tsx";
import { messageOf, nameOf } from "@/api/failure.ts";
import type { Message } from "@/api/answers.ts";
import {
  FILES_PER_MESSAGE,
  checkUpload,
  clock,
  sizeOf,
} from "../chat/files.tsx";
import { RunSheet, RunWorkflow, useOffered } from "./run-workflow-view.tsx";
import { useReplyDraft } from "../chat/reply-draft-view.tsx";
import {
  canDictate,
  canRecord,
  dictate,
  extensionOf,
  recordNote,
  type VoiceNote,
} from "./microphone.ts";

// A drafted reply is read here too: on a tall screen it may take more of it.
const maxHeight = () => Math.max(168, globalThis.innerHeight * 0.4);
const SLASH = ["new", "stop", "status", "select", "help"];
// Commands that take a name: picking one from the menu starts the line.
const SLASH_ARG = new Set(["select"]);
const SLASH_HELP: Readonly<Record<string, string>> = CHAT.slash;

interface PlusItem {
  id: string;
  label: string;
  icon: LucideIcon;
  run: () => void;
}

// The phone's one + button: what else can go in a message, as a list of actions.
function PlusSheet({
  open,
  onOpenChange,
  testID,
  items,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  testID: string;
  items: PlusItem[];
}) {
  useBottomSheet(open);
  return (
    <Drawer open={open} onOpenChange={onOpenChange}>
      <DrawerContent data-testid={`${testID}-plus-sheet`}>
        <DrawerTitle className="sr-only">{CHAT.addToMessage}</DrawerTitle>
        <DrawerDescription className="sr-only">
          {CHAT.addToMessage}
        </DrawerDescription>
        <div className="flex flex-col pb-2">
          {items.map((it) => (
            <button
              key={it.id}
              type="button"
              data-testid={`${testID}-plus-${it.id}`}
              onClick={it.run}
              className="flex h-14 items-center gap-3 border-b border-border px-4 text-left text-[15px] active:bg-accent"
            >
              <it.icon className="size-5 text-muted-foreground" />
              {it.label}
            </button>
          ))}
        </div>
      </DrawerContent>
    </Drawer>
  );
}

interface Props {
  channel: string;
  re?: string | null;
  placeholder: string;
  autoFocus?: boolean;
  testID?: string;
  /** What tags me in this thread and waits for my reply. */
  tag?: Message | null;
  /** After a message was sent from here, with the board's copy of it once it is there: where it is shown is somewhere else. */
  onSent?: (sent: Promise<Message | null>) => void;
  /** Where a conversation begins and there are several agents to choose from: a button in the box says which one it is with, and changes it. */
  pick?: {
    agents: readonly { id: string }[];
    choose: (id: string) => void;
  } | null;
}

/** A file to upload for the chip of `key`. */
interface ChipUpload {
  key: string;
  name: string;
  blob: Blob;
}

/** One quiet choice inside the box: its value, and the device's own list over the whole button. */
function Choice({
  value,
  options,
  label,
  testID,
  disabled,
  onChoose,
}: {
  value: string;
  options: readonly { id: string; name: string }[];
  label: string;
  testID: string;
  disabled?: boolean;
  onChoose: (id: string) => void;
}) {
  return (
    <label className="relative flex min-h-11 min-w-0 items-center gap-1 pr-2 pl-3 text-xs text-muted-foreground hover:text-foreground sm:min-h-9">
      <span className="truncate">
        {options.find((o) => o.id === value)?.name}
      </span>
      <ChevronDown aria-hidden className="size-3.5 shrink-0" />
      {/* 16px, or a phone zooms in on it. */}
      <select
        value={value}
        disabled={disabled}
        onChange={(e) => onChoose(e.target.value)}
        aria-label={label}
        data-testid={testID}
        className="absolute inset-0 w-full cursor-pointer appearance-none text-base opacity-0"
      >
        {options.map((o) => (
          <option key={o.id} value={o.id}>
            {o.name}
          </option>
        ))}
      </select>
    </label>
  );
}

export function Composer({
  channel,
  re = null,
  placeholder,
  autoFocus,
  testID = "composer",
  tag = null,
  onSent,
  pick: agents = null,
}: Props) {
  const { actions, me, board, agentsHere, state, compose, setCompose } =
    useChat();
  const { navigate, api, ensureSession } = useApp();
  const coarse = useMedia("(pointer: coarse)");
  const narrow = useNarrow();
  const offered = useOffered(api);
  // The code the conversation begun here works on: as the agent does, unless a new copy is chosen for it.
  const [ownCopy, setOwnCopy] = useState(false);
  const [plusOpen, setPlusOpen] = useState(false);
  const [runOpen, setRunOpen] = useState(false);
  // What you were writing waits per person, board, channel and thread (drafts.ts).
  const keyIn = (c: string) => `${me || ""}:${board}:${c}:${re || ""}`;
  const key = keyIn(channel);
  const [text, setText] = useState(() => getDraft(key));
  const [sel, setSel] = useState(0);
  const [pick, setPick] = useState(0);
  const [dismissed, setDismissed] = useState<
    { start: number; query: string } | "slash" | null
  >(null);
  const input = useRef<HTMLTextAreaElement | null>(null);
  const caret = useRef<number | null>(null);
  const picker = useRef<HTMLInputElement | null>(null);
  // Files on their way (src/composer/chips.ts, per composer: they stay when the channel changes and on a
  // reload): {key, name, size, preview, status: uploading|ready|failed, file (the attachment), error}
  const pending = useSyncExternalStore(subscribeChips, () => getChips(key));
  const uploading = pending.some((p) => p.status === "uploading");
  // A file that did not upload stops the message going without it.
  const blocked = pending.some((p) => p.status === "failed");
  // The microphone: a voice note and dictation, each a lifecycle (src/composer/voice-control.ts), made once
  // for this composer. The latest key and text are read through refs, so a callback of an old
  // render never writes into another channel.
  const [, changed] = useState(0);
  const latest = useRef({ key, text: "" });
  const voice = useRef<{
    rec: RecorderControl<VoiceNote>;
    dict: DictationControl;
  } | null>(null);
  if (!voice.current) {
    voice.current = {
      rec: createRecorder<VoiceNote>({
        record: (opts) => recordNote(opts),
        onChange: () => changed((n) => n + 1),
        onRefused: () => toast(CHAT.micRefused()),
        onLost: () => toast(CHAT.voiceLost),
        onFailed: () => toast(CHAT.voiceSaveFailed),
      }),
      dict: createDictation({
        dictate,
        onChange: () => changed((n) => n + 1),
        onRefused: () => toast(CHAT.micRefused()),
      }),
    };
  }
  const { rec, dict } = voice.current;
  const recSnap = rec.snapshot();
  const recording = recSnap.state === "recording" ? recSnap : null;
  const dictating = dict.state === "listening";
  const voiceOk = canRecord();
  // Dictation is for a keyboard without its own: a phone's keyboard has a
  // microphone already, and the composer's row is too narrow for two. The
  // voice note (which keeps its transcript) stays on every screen.
  const dictateOk = canDictate() && !coarse && !narrow;
  const ready = pending.filter((p) => p.status === "ready");
  const members: string[] = store.mentionable(state, { agents: agentsHere });
  // My own agent's channel: what is written here is addressed to it, and it takes commands.
  const owner = store.channelAgent(channel);
  const myAgent =
    agentsHere &&
    owner &&
    store.ownerOf(owner).toLowerCase() === String(me || "").toLowerCase()
      ? owner
      : null;
  // Who the box is to, where that can be changed.
  const to =
    agents && agents.agents.length > 1
      ? (agents.agents.find((g) => store.agentChannel(g.id) === channel)?.id ??
        null)
      : null;
  const copies =
    !re && myAgent ? (store.agentOf(state, myAgent)?.copies ?? null) : null;
  const at = sel >= 0 ? mentionAt(text, sel) : null;
  const mentionOptions =
    at &&
    !(
      dismissed !== null &&
      dismissed !== "slash" &&
      dismissed.start === at.start
    )
      ? mentionCandidates(members, at.query)
      : [];
  const slashQuery =
    myAgent && /^\/[a-z]*$/i.test(text) && dismissed !== "slash"
      ? text.slice(1).toLowerCase()
      : null;
  const slashOptions: string[] =
    slashQuery !== null ? SLASH.filter((c) => c.startsWith(slashQuery)) : [];
  const options: string[] = slashOptions.length ? slashOptions : mentionOptions;
  const mode = slashOptions.length ? "slash" : "mention";

  latest.current.key = key;
  latest.current.text = text;
  useEffect(() => {
    setText(getDraft(key));
    setPick(0);
    // The microphone belongs to the composer it began in: another channel or thread ends it.
    rec.teardown();
    dict.rekey(key);
  }, [key, rec, dict]);

  // Picked, pasted or dropped: each uploads now; the message waits for them. A chip belongs to
  // the composer it was added in (`key` of that render), wherever the person is when it lands.
  const upload = (k: string, c: ChipUpload) => {
    Promise.resolve()
      .then(() => checkUpload(c.blob, c.name))
      .then(() => opened(actions).uploadFile(c.blob, { name: c.name }))
      .then((file) => chipEvent(k, c.key, "uploaded", { file }))
      .catch((e: unknown) =>
        chipEvent(k, c.key, "failed", {
          error:
            nameOf(e) === "TypeError"
              ? friendly(e)
              : messageOf(e) || CHAT.fileFailed,
        }),
      );
  };
  const addFiles = (
    list: ArrayLike<Blob & { readonly name?: string }> | null | undefined,
    opts: { name?: string; voice?: boolean; durationMs?: number } = {},
  ) => {
    const files = Array.from(list || []).slice(
      0,
      Math.max(0, FILES_PER_MESSAGE - pending.length),
    );
    if (list && list.length > files.length)
      toast(CHAT.filesTooMany(FILES_PER_MESSAGE));
    for (const blob of files) {
      const name = opts.name || blob.name || "file";
      const chip: NewChip & ChipUpload = {
        key: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        name,
        label: opts.voice
          ? `${CHAT.voiceNote} ${clock(opts.durationMs)}`
          : name,
        size: blob.size,
        preview: (blob.type || "").startsWith("image/")
          ? URL.createObjectURL(blob)
          : null,
        voice: !!opts.voice,
        blob,
      };
      addChip(key, chip);
      upload(key, chip);
    }
  };
  const retryFile = (p: Chip) => {
    if (p.blob && chipEvent(key, p.key, "retry").ok)
      upload(key, { key: p.key, name: p.name, blob: p.blob });
  };
  const dropPending = (k: string) => chipEvent(key, k, "remove");

  const startNote = async () => {
    // A recording is a long thing to do on a sign-in that may have ended: ask first (the banner says so).
    if (!(await ensureSession({ maxAgeMs: 30_000 }))) return;
    await rec.start();
  };
  const finishNote = async () => {
    const k = key;
    const note = await rec.finish();
    // The composer moved on (or was left) while the note was collected: it is not this one's.
    if (!note || !note.blob.size || latest.current.key !== k) return;
    const stamp = new Date().toISOString().slice(0, 16).replace(/[-:T]/g, "");
    addFiles([note.blob], {
      name: `voice-note-${stamp}.${extensionOf(note.type)}`,
      voice: true,
      durationMs: note.duration_ms,
    });
    // What was said goes in the message's own text, where its reader (a person or an
    // agent) finds it and its writer can still correct it: a file carries no words.
    const said = String(note.transcript || "").trim();
    if (said) {
      const v = [latest.current.text.trimEnd(), said].filter(Boolean).join(" ");
      setText(v);
      setDraft(k, v);
    }
  };
  const cancelNote = () => rec.cancel();

  const toggleDictation = () => {
    if (dict.state === "listening") {
      dict.stop();
      return;
    }
    const base = text.trimEnd();
    const k = key;
    dict.start({
      key: k,
      onText: (heard: string, interim: string) => {
        const v = [base, `${heard} ${interim}`.trim()]
          .filter(Boolean)
          .join(" ");
        setText(v);
        setDraft(k, v);
      },
    });
  };
  // Leaving the composer ends the microphone, whatever it was doing, even a permission
  // prompt the person has not answered yet (the stream that arrives late is let go).
  useEffect(
    () => () => {
      rec.teardown();
      dict.teardown();
    },
    [rec, dict],
  );

  // A message put back here (edit and resend, ask about this). The composer it is for takes
  // it; one that nobody takes in time is cleared, so it never lands in a composer much later.
  useEffect(() => {
    const what = composeFor(compose, { channel, re });
    if (what === "stale") {
      setCompose(null);
      return undefined;
    }
    if (what === "take" && compose) {
      setText(compose.text);
      setDraft(key, compose.text);
      caret.current = compose.text.length;
      setSel(compose.text.length);
      setCompose(null);
      input.current?.focus();
      return undefined;
    }
    if (what === "wait") {
      const mine = compose;
      const t = setTimeout(
        () => setCompose((c) => (c === mine ? null : c)),
        composeExpiresIn(compose) + 50,
      );
      return () => clearTimeout(t);
    }
    return undefined;
  }, [compose, channel, re, key, setCompose]);

  // My agent writes my reply here when I ask it to.
  const { writing, band } = useReplyDraft(tag, key, text, (v) => change(v));
  const shown = writing ? writing.text : text;

  // The box grows with what you write, up to a few lines.
  useLayoutEffect(() => {
    const el = input.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(maxHeight(), el.scrollHeight)}px`;
  }, [shown]);

  // After a mention is put in, the caret goes after it -- in the same commit
  // as the new text, so a key typed next lands there.
  useLayoutEffect(() => {
    const c = caret.current;
    const el = input.current;
    if (c === null || !el) return;
    caret.current = null;
    el.setSelectionRange(c, c);
  });

  const change = (v: string, cursor?: number) => {
    setText(v);
    setDraft(key, v);
    setPick(0);
    setDismissed(null);
    if (typeof cursor === "number") setSel(cursor);
  };

  // What is written so far goes with the choice.
  const pickAgent = (id: string) => {
    const next = keyIn(store.agentChannel(id));
    setDraft(next, text);
    clearDraft(key);
    moveChips(key, next);
    agents?.choose(id);
  };

  const clear = () => {
    clearDraft(key);
    setText("");
    setSel(0);
    input.current?.focus();
  };

  // The run my agent is working on here: in this thread, or anywhere in its channel.
  const runningHere = () => {
    const all = Object.values(state.messages).filter(
      (m) =>
        m.channel === channel &&
        store.isRun(m) &&
        m.labels?.run === "running" &&
        store.isMyAgents(state, m) &&
        (!re || m.re === re),
    );
    return all.sort((x, y) => store.at(x) - store.at(y)).at(-1) || null;
  };

  const command = (c: string) => {
    clear();
    if (c === "new") {
      // The runner answers it: this thread starts over with a fresh session.
      opened(actions).send({ channel, re, text: "/new" });
    } else if (c === "stop") {
      const running = runningHere();
      if (running)
        opened(actions)
          .stop(running.id)
          .catch(() => {});
      else toast(CHAT.notWorking(store.nameOf(state, myAgent ?? "")));
    } else if (c === "status") {
      navigate(youPath("agent"));
    } else if (c === "select") {
      // The runner answers it: what the dev URL shows and what it can show.
      opened(actions).send({ channel, re, text: "/select" });
    } else {
      toast(SLASH.map((x) => `/${x} — ${SLASH_HELP[x]}`).join("\n"), {
        duration: 8000,
      });
    }
  };

  const choose = (opt: string) => {
    if (mode === "slash" && SLASH_ARG.has(opt)) {
      const line = `/${opt} `;
      caret.current = line.length;
      change(line, line.length);
      setDismissed("slash");
      input.current?.focus();
      return undefined;
    }
    if (mode === "slash") return command(opt);
    if (!at) return undefined;
    const r = applyMention(text, at, sel, opt);
    caret.current = r.cursor;
    change(r.text, r.cursor);
    input.current?.focus();
    return undefined;
  };

  const send = () => {
    const body = text.trim();
    // A file still going is waited for; one that failed stops the message (it is on screen, with
    // a way to try again or remove it): the message never goes without a file it was written with.
    if (writing || uploading || blocked || (!body && !ready.length)) return;
    const cmd = myAgent && !ready.length ? /^\/([a-z]+)$/i.exec(body) : null;
    const word = cmd && cmd[1] ? cmd[1].toLowerCase() : null;
    if (word && SLASH.includes(word)) return command(word);
    const files = readyAttachments(key);
    clear();
    clearChips(key);
    const sent = opened(actions).send({
      channel,
      re,
      text: body,
      files,
      ...(copies && ownCopy ? { labels: { copy: "new" } } : {}),
    });
    setOwnCopy(false);
    onSent?.(sent);
    return undefined;
  };

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    const k = e.key;
    if (options.length) {
      if (k === "ArrowDown" || k === "ArrowUp") {
        e.preventDefault();
        setPick(
          (p) =>
            (p + (k === "ArrowDown" ? 1 : options.length - 1)) % options.length,
        );
        return;
      }
      if (k === "Tab" || (k === "Enter" && !e.shiftKey)) {
        e.preventDefault();
        const opt = options[Math.min(pick, options.length - 1)];
        if (opt !== undefined) choose(opt);
        return;
      }
      if (k === "Escape") {
        e.preventDefault();
        setDismissed(mode === "slash" ? "slash" : at);
        return;
      }
    }
    if (k === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing && !coarse) {
      e.preventDefault();
      send();
    }
  };

  const track = (e: SyntheticEvent<HTMLTextAreaElement>) =>
    setSel(
      e.currentTarget.selectionStart === e.currentTarget.selectionEnd
        ? e.currentTarget.selectionStart
        : -1,
    );

  return (
    <div
      className="relative mx-auto w-full max-w-3xl bg-background px-3 pt-2 pb-[max(0.5rem,env(safe-area-inset-bottom))] sm:px-4 sm:pb-4"
      onDragOver={(e: DragEvent<HTMLDivElement>) => {
        if (
          e.dataTransfer &&
          Array.from(e.dataTransfer.types || []).includes("Files")
        )
          e.preventDefault();
      }}
      onDrop={(e: DragEvent<HTMLDivElement>) => {
        if (
          e.dataTransfer &&
          e.dataTransfer.files &&
          e.dataTransfer.files.length
        ) {
          e.preventDefault();
          addFiles(e.dataTransfer.files);
        }
      }}
    >
      {options.length ? (
        <div
          className="absolute inset-x-3 bottom-full z-20 mb-1 overflow-clip rounded-(--radius-panel) border border-border border-t-[length:var(--panel-edge,2px)] border-t-[color:var(--panel-edge-color,var(--primary))] bg-popover sm:inset-x-4"
          data-testid={mode === "slash" ? "slash-menu" : "mention-menu"}
          role="listbox"
        >
          {options.map((opt, i) => (
            <button
              type="button"
              key={opt}
              role="option"
              aria-selected={i === pick}
              data-testid={mode === "slash" ? `slash-${opt}` : `mention-${opt}`}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => choose(opt)}
              className={cn(
                "flex w-full items-center gap-2 px-3 py-2.5 text-left text-sm pointer-coarse:min-h-11",
                i === pick && "bg-accent",
              )}
            >
              {mode === "slash" ? (
                <>
                  <span className="font-mono font-semibold text-primary">{`/${opt}`}</span>
                  <span className="ml-auto truncate text-xs text-muted-foreground">
                    {SLASH_HELP[opt]}
                  </span>
                </>
              ) : (
                <>
                  {store.isAgent(opt) ? (
                    <Bot className="size-4 text-success" />
                  ) : (
                    <User className="size-4 text-muted-foreground" />
                  )}
                  <span className="font-mono font-medium">{`@${opt}`}</span>
                  <span className="meta ml-auto text-muted-foreground">
                    {store.isAgent(opt)
                      ? `${store.nameOf(state, opt)} · ${store.whoseOf(opt, me)}`
                      : CHAT.person}
                  </span>
                </>
              )}
            </button>
          ))}
        </div>
      ) : null}
      {pending.length ? (
        <div
          className="mb-2 flex flex-wrap gap-1.5"
          data-testid={`${testID}-files`}
        >
          {pending.map((p) => (
            <div
              key={p.key}
              className={cn(
                "flex max-w-56 items-center gap-1.5 rounded-(--radius-control) border px-1.5 py-1",
                p.status === "failed"
                  ? "border-destructive text-destructive"
                  : "border-border",
              )}
              data-testid={`pending-${p.name}`}
              data-status={p.status}
              title={p.error || `${p.name} · ${sizeOf(p.size)}`}
            >
              {p.preview ? (
                <img
                  src={p.preview}
                  alt=""
                  className="size-8 shrink-0 object-cover"
                />
              ) : (
                <FileText className="size-4 shrink-0 text-muted-foreground" />
              )}
              {p.voice ? (
                <Mic className="size-4 shrink-0 text-primary" />
              ) : null}
              <span className="min-w-0 flex-1 truncate font-mono text-[11px]">
                {p.status === "failed"
                  ? `${CHAT.fileFailed}: ${p.error || p.name}`
                  : p.label || p.name}
              </span>
              {p.status === "uploading" ? (
                <LoaderCircle className="size-3.5 shrink-0 animate-spin text-muted-foreground" />
              ) : null}
              {p.status === "failed" && p.blob ? (
                <button
                  type="button"
                  onClick={() => retryFile(p)}
                  data-testid={`pending-retry-${p.name}`}
                  className="tap shrink-0 font-mono text-[11px] underline"
                >
                  {CHAT.fileRetry}
                </button>
              ) : null}
              <button
                type="button"
                onClick={() => dropPending(p.key)}
                aria-label={CHAT.fileRemove}
                data-testid={`pending-remove-${p.name}`}
                className="tap shrink-0 text-muted-foreground hover:text-foreground"
              >
                <X className="size-3.5" />
              </button>
            </div>
          ))}
        </div>
      ) : null}
      {blocked ? (
        <p
          role="alert"
          className="mb-2 border-l-2 border-destructive py-0.5 pl-2 text-xs text-destructive"
          data-testid={`${testID}-blocked`}
        >
          {CHAT.filesBlocked}
        </p>
      ) : null}
      {recording ? (
        <div
          className="flex items-center gap-2"
          data-testid={`${testID}-recording`}
        >
          <Button
            type="button"
            size="icon"
            variant="ghost"
            onClick={cancelNote}
            aria-label={CHAT.voiceCancel}
            data-testid={`${testID}-voice-cancel`}
            className="size-11 shrink-0 text-destructive"
          >
            <X className="size-5" />
          </Button>
          <div className="flex min-h-11 min-w-0 flex-1 items-center gap-2 rounded-(--radius-control) border border-destructive/60 bg-card px-3">
            <span className="size-2.5 shrink-0 rounded-(--radius-pill) animate-pulse bg-destructive" />
            <span className="shrink-0 font-mono text-sm tabular-nums">
              {clock(recording.ms)}
            </span>
            <span
              className="min-w-0 flex-1 truncate text-sm text-subtle-foreground italic"
              data-testid={`${testID}-voice-words`}
            >
              {recording.words || CHAT.voiceListening}
            </span>
          </div>
          <Button
            type="button"
            size="icon"
            onClick={finishNote}
            aria-label={CHAT.voiceDone}
            data-testid={`${testID}-voice-done`}
            className="size-11 shrink-0"
          >
            <Check className="size-5" />
          </Button>
        </div>
      ) : (
        <div className="flex items-end gap-2">
          <input
            ref={picker}
            type="file"
            multiple
            hidden
            data-testid={`${testID}-picker`}
            onChange={(e) => {
              addFiles(e.target.files);
              e.target.value = "";
            }}
          />
          {narrow ? (
            <Button
              type="button"
              size="icon"
              variant="ghost"
              data-testid={`${testID}-plus`}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => setPlusOpen(true)}
              aria-label={CHAT.addToMessage}
              className="size-11 shrink-0"
            >
              <Plus className="size-6" />
            </Button>
          ) : (
            <>
              <Button
                type="button"
                size="icon"
                variant="ghost"
                data-testid={`${testID}-attach`}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => picker.current && picker.current.click()}
                aria-label={CHAT.attach}
                className="size-11 shrink-0"
              >
                <Paperclip className="size-5" />
              </Button>
              <RunWorkflow channel={channel} threadRoot={re} testID={testID} />
            </>
          )}
          <div className="flex min-w-0 flex-1 flex-col">
            {band}
            <div className="flex flex-col rounded-(--radius-control) border border-input bg-card focus-within:border-primary">
              <textarea
                ref={input}
                data-testid={testID}
                value={shown}
                readOnly={!!writing}
                aria-busy={!!writing}
                rows={1}
                onChange={(e) =>
                  change(e.target.value, e.target.selectionStart)
                }
                onSelect={track}
                onKeyUp={track}
                onClick={track}
                onKeyDown={onKeyDown}
                onPaste={(e: ClipboardEvent<HTMLTextAreaElement>) => {
                  const files = e.clipboardData && e.clipboardData.files;
                  if (files && files.length) {
                    e.preventDefault();
                    addFiles(files);
                  }
                }}
                placeholder={writing ? writing.says : placeholder}
                aria-label={placeholder}
                autoFocus={autoFocus}
                enterKeyHint={coarse ? "enter" : "send"}
                className="max-h-[max(168px,40dvh)] min-h-11 w-full min-w-0 resize-none bg-transparent px-3 py-2.5 text-base leading-6 outline-none placeholder:text-dim md:text-[15px]"
              />
              {(to && agents) || (copies && myAgent) ? (
                <div className="flex max-w-full self-start">
                  {to && agents ? (
                    <Choice
                      value={to}
                      disabled={uploading}
                      label={HOME.pick}
                      testID="agent-pick"
                      onChoose={pickAgent}
                      options={agents.agents.map((g) => ({
                        id: g.id,
                        name: store.nameOf(state, g.id),
                      }))}
                    />
                  ) : null}
                  {copies && myAgent ? (
                    <Choice
                      value={ownCopy ? "new" : "agent"}
                      label={HOME.copy}
                      testID="copy-pick"
                      onChoose={(id) => setOwnCopy(id === "new")}
                      options={[
                        {
                          id: "agent",
                          name:
                            copies === "main"
                              ? HOME.copies.main
                              : HOME.copies.own(store.nameOf(state, myAgent)),
                        },
                        { id: "new", name: HOME.copies.new },
                      ]}
                    />
                  ) : null}
                </div>
              ) : null}
            </div>
          </div>
          {dictateOk && !writing ? (
            <Button
              type="button"
              size="icon"
              variant={dictating ? "default" : "ghost"}
              data-testid={`${testID}-dictate`}
              aria-pressed={!!dictating}
              onMouseDown={(e) => e.preventDefault()}
              onClick={toggleDictation}
              aria-label={dictating ? CHAT.dictateStop : CHAT.dictate}
              className={cn("size-11 shrink-0", dictating && "animate-pulse")}
            >
              <AudioLines className="size-5" />
            </Button>
          ) : null}
          {voiceOk && !narrow && !text.trim() && !dictating && !writing ? (
            <Button
              type="button"
              size="icon"
              variant="ghost"
              data-testid={`${testID}-voice`}
              disabled={recSnap.state !== "idle"}
              onMouseDown={(e) => e.preventDefault()}
              onClick={startNote}
              aria-label={CHAT.voiceRecord}
              className="size-11 shrink-0"
            >
              <Mic className="size-5" />
            </Button>
          ) : null}
          {writing ? (
            <Button
              type="button"
              size="icon"
              disabled={!writing.stop}
              onClick={() => writing.stop?.()}
              aria-label={CHAT.stop}
              data-testid={`${testID}-stop`}
              className="size-11 shrink-0"
            >
              <Square className="size-4 fill-current" />
            </Button>
          ) : (
            <Button
              type="button"
              size="icon"
              data-testid={`${testID}-send`}
              onMouseDown={(e) => e.preventDefault()}
              onClick={send}
              disabled={uploading || blocked || (!text.trim() && !ready.length)}
              aria-label={CHAT.send}
              className="size-11 shrink-0"
            >
              <ArrowUp className="size-5" />
            </Button>
          )}
        </div>
      )}
      {narrow ? (
        <>
          <PlusSheet
            open={plusOpen}
            onOpenChange={setPlusOpen}
            testID={testID}
            items={[
              // The picker opens in this very tap: a browser lets a file dialog open only from one.
              {
                id: "file",
                label: CHAT.photoOrFile,
                icon: ImagePlus,
                run: () => {
                  picker.current?.click();
                  setPlusOpen(false);
                },
              },
              voiceOk && {
                id: "voice",
                label: CHAT.voiceNote,
                icon: Mic,
                run: () => {
                  setPlusOpen(false);
                  startNote();
                },
              },
              offered && {
                id: "run",
                label: CHAT.runWorkflow,
                icon: Play,
                run: () => {
                  setPlusOpen(false);
                  setRunOpen(true);
                },
              },
            ].filter((it): it is PlusItem => !!it)}
          />
          {offered ? (
            <RunSheet
              open={runOpen}
              onOpenChange={setRunOpen}
              channel={channel}
              threadRoot={re}
              offered={offered}
            />
          ) : null}
        </>
      ) : null}
    </div>
  );
}
