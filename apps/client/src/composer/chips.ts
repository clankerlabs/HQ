// src/composer/chips.ts -- the files of each composer, until they are sent: the chips under the text
// box (src/composer/chip-lifecycle.ts is a chip's own lifecycle). Kept per composer KEY (person, board,
// channel, thread, the key drafts.ts uses), so
//  - going to another channel and back finds them where they were,
//  - an upload that finishes after the person moved on lands on the composer it began in,
//  - a reload keeps the files that were uploaded (the attachment ids, in session storage;
//    the bytes of one still going, or one that failed, cannot outlive the page),
//  - a chip whose upload failed BLOCKS the send (composer.tsx): it is shown as failed with a
//    way to retry or remove it, never dropped when the message goes without it.
// Plain TypeScript (chips.test.ts): the preview object URLs are revoked when a chip leaves.

import {
  transition,
  type TransitionResult,
} from "@clankerlabs/common/core/lifecycle";
import type { Attachment } from "../api/answers.ts";
import {
  chip as chipLifecycle,
  type ChipEvent,
  type ChipState,
} from "./chip-lifecycle.ts";

/** A file on its way into a message. */
export interface Chip {
  /** The chip's own id (not the file's): what an event names. */
  readonly key: string;
  readonly name: string;
  readonly label: string;
  readonly size: number;
  /** An object URL of the bytes, revoked when the chip leaves. */
  readonly preview: string | null;
  readonly voice: boolean;
  readonly status: ChipState;
  /** The attachment the board answered, once uploaded. */
  readonly file: Attachment | null;
  /** Why the upload failed. */
  readonly error: string | null;
  /** The bytes, while they may still be uploaded again (not kept over a reload). */
  readonly blob: Blob | null;
}

/** A chip as `addChip` takes it: the lifecycle gives it its status. */
export type NewChip = Pick<
  Chip,
  "key" | "name" | "label" | "size" | "preview" | "voice"
> &
  Partial<Pick<Chip, "file" | "error" | "blob">>;

/** What an event may carry to a chip: the board's attachment (uploaded) or the reason (failed). */
export interface ChipPatch {
  readonly file?: Attachment | null;
  readonly error?: string | null;
}

/** The step of a chip's lifecycle, or the refusal of an event for a chip that is not there. */
export type ChipResult =
  | TransitionResult<ChipState>
  | { readonly ok: false; readonly reason: "no-such-chip" };

type Store = Pick<Storage, "getItem" | "setItem" | "removeItem">;
type Listener = (key: string) => void;

/** What a reload keeps of a ready chip (JSON in session storage). */
interface Saved {
  readonly key: string;
  readonly name?: string;
  readonly label?: string;
  readonly size?: number;
  readonly voice?: boolean;
  readonly file: Attachment;
}

const PREFIX = "clanker-files:";
const EMPTY: readonly Chip[] = Object.freeze([]);
const lists = new Map<string, readonly Chip[]>();
const subscribers = new Set<Listener>();

function store(): Store | null {
  try {
    return globalThis.sessionStorage || null;
  } catch {
    return null;
  }
}

function revoke(c: Chip): void {
  if (!c || !c.preview) return;
  try {
    globalThis.URL.revokeObjectURL(c.preview);
  } catch {
    /* not an object URL */
  }
}

function persist(key: string, list: readonly Chip[]): void {
  const s = store();
  if (!s) return;
  const keep = list
    .filter((c) => c.status === "ready" && c.file)
    .map((c) => ({
      key: c.key,
      name: c.name,
      label: c.label,
      size: c.size,
      voice: !!c.voice,
      file: c.file,
    }));
  try {
    if (keep.length) s.setItem(PREFIX + key, JSON.stringify(keep));
    else s.removeItem(PREFIX + key);
  } catch {
    /* full or refused: the in-memory copy still serves this page */
  }
}

const isSaved = (c: unknown): c is Saved => {
  if (!c || typeof c !== "object") return false;
  const { key, file } = c as { key?: unknown; file?: unknown };
  return (
    typeof key === "string" &&
    !!file &&
    typeof file === "object" &&
    typeof (file as { id?: unknown }).id === "string"
  );
};

function hydrate(key: string): readonly Chip[] {
  const s = store();
  let saved: unknown = [];
  try {
    const raw = s && s.getItem(PREFIX + key);
    saved = raw ? JSON.parse(raw) : [];
  } catch {
    saved = [];
  }
  if (!Array.isArray(saved)) return EMPTY;
  const list: Chip[] = (saved as unknown[]).filter(isSaved).map(
    (c): Chip => ({
      key: c.key,
      name: c.name || c.file.name || "file",
      label: c.label || c.name || c.file.name,
      size: Number(c.size) || 0,
      preview: null,
      voice: !!c.voice,
      status: "ready",
      file: c.file,
      error: null,
      blob: null,
    }),
  );
  return list.length ? list : EMPTY;
}

/** The files of one composer go to another: the message is for someone else now. */
export function moveChips(from: string, to: string): void {
  const list = getChips(from);
  if (!list.length || from === to) return;
  set(to, getChips(to).concat(list));
  set(from, EMPTY);
}

function set(key: string, list: readonly Chip[]): void {
  if (list.length) lists.set(key, list);
  else lists.set(key, EMPTY);
  persist(key, list);
  for (const fn of Array.from(subscribers)) fn(key);
}

/** The chips of a composer: the same array until one changes. */
export function getChips(key: string): readonly Chip[] {
  let list = lists.get(key);
  if (!list) {
    list = hydrate(key);
    lists.set(key, list);
  }
  return list;
}

/** A file begins uploading: `{key, name, label, size, preview, voice, blob}` (status is the lifecycle's). */
export function addChip(key: string, c: NewChip): void {
  set(
    key,
    getChips(key).concat({
      error: null,
      file: null,
      blob: null,
      ...c,
      status: chipLifecycle.initial,
    }),
  );
}

/**
 * An event for one chip -- uploaded {file}, failed {error}, retry, remove -- by the chip's
 * lifecycle. -> its step result: a refusal (a late answer for a removed chip) changes nothing.
 */
export function chipEvent(
  key: string,
  chipKey: string,
  event: ChipEvent,
  patch: ChipPatch = {},
): ChipResult {
  const list = getChips(key);
  const at = list.findIndex((c) => c.key === chipKey);
  if (at < 0) return { ok: false, reason: "no-such-chip" };
  const c = list[at];
  if (!c) return { ok: false, reason: "no-such-chip" };
  const r = transition(chipLifecycle, c.status, event);
  if (!r.ok) return r;
  if (r.state === "removed") {
    revoke(c);
    set(
      key,
      list.filter((x) => x !== c),
    );
    return r;
  }
  const next = { ...c, status: r.state };
  if (event === "uploaded")
    Object.assign(next, { file: patch.file || null, error: null, blob: null });
  if (event === "failed") Object.assign(next, { error: patch.error || null });
  if (event === "retry") next.error = null;
  set(
    key,
    list.map((x) => (x === c ? next : x)),
  );
  return r;
}

/** The attachments of the chips that are ready, in order. */
export function readyAttachments(key: string): Attachment[] {
  return getChips(key)
    .filter((c) => c.status === "ready" && c.file)
    .flatMap((c) => (c.file ? [c.file] : []));
}

/** The message went: every chip is spent. */
export function clearChips(key: string): void {
  for (const c of getChips(key)) revoke(c);
  set(key, EMPTY);
}

export function subscribeChips(fn: Listener): () => boolean {
  subscribers.add(fn);
  return () => subscribers.delete(fn);
}
