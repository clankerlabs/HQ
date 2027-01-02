// src/chat/files.tsx -- the files on a message (the board's attachments):
// images shown in place, sound played in place, a page (HTML) opened over the
// conversation, anything else as a download.

import { useState } from "react";
import { AppWindow, Download, FileText, Mic, X } from "lucide-react";

import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
  cn,
} from "@clankerlabs/common/ui";
import { CHAT } from "@/copy/index.ts";
import { useChat } from "./chat-provider.tsx";
import type { Attachment } from "@/api/answers.ts";

const FILE_MAX_BYTES = 4 * 1024 * 1024; // the board's cap for one upload
export const FILES_PER_MESSAGE = 10;

export function sizeOf(n: number): string {
  if (n >= 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  if (n >= 1024) return `${Math.ceil(n / 1024)} KB`;
  return `${n} B`;
}

export function clock(ms: number | null | undefined): string {
  const s = Math.round((ms || 0) / 1000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

/** A file before it is sent: refused here when it is over the cap, so nobody waits on an upload that cannot land. */
export function checkUpload(
  file: { size: number; name?: string },
  name?: string,
): void {
  if (!file.size) throw new Error(`${name || file.name} is empty`);
  if (file.size > FILE_MAX_BYTES)
    throw new Error(
      `${name || file.name} is ${sizeOf(file.size)}; a file is at most ${sizeOf(FILE_MAX_BYTES)}`,
    );
}

const kindOf = (f: { type: string }): "image" | "audio" | "page" | "file" =>
  String(f.type).startsWith("image/")
    ? "image"
    : String(f.type).startsWith("audio/")
      ? "audio"
      : f.type === "text/html"
        ? "page"
        : "file";

/**
 * A page, opened over the conversation: the whole screen on a phone. It runs in a frame with no origin (here
 * and by the headers it is served with: pages/_worker.ts), so nothing in it reaches the app or another site.
 */
function PageFile({ file, url }: { file: Attachment; url: string }) {
  const [open, setOpen] = useState(false);
  const title = file.name.replace(/\.html?$/i, "");
  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        className="flex min-h-11 w-full max-w-sm items-center gap-2.5 rounded-(--radius-control) border border-border px-3 py-2 text-left hover:bg-accent"
        data-testid={`file-${file.name}`}
      >
        <AppWindow className="size-4 shrink-0 text-primary" />
        <span className="min-w-0 flex-1 truncate text-sm">{title}</span>
        <span className="shrink-0 text-xs text-muted-foreground">
          {CHAT.openPage}
        </span>
      </button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent
          showCloseButton={false}
          className="top-[var(--app-top,0px)] left-0 flex h-[var(--app-height,100dvh)] max-h-none max-w-none translate-x-0 translate-y-0 flex-col gap-0 overflow-hidden rounded-none border-0 p-0 sm:top-[50%] sm:left-[50%] sm:h-[90dvh] sm:max-w-[min(72rem,calc(100%-3rem))] sm:translate-x-[-50%] sm:translate-y-[-50%] sm:rounded-(--radius-panel) sm:border"
          data-testid="page-view"
        >
          <header className="flex shrink-0 items-center gap-1 border-b border-border px-2 pt-[env(safe-area-inset-top)]">
            <div className="min-w-0 flex-1 px-2 py-2">
              <DialogTitle className="truncate">{title}</DialogTitle>
              <DialogDescription className="text-xs">
                {CHAT.pageNote}
              </DialogDescription>
            </div>
            <Button asChild variant="ghost" size="icon" className="size-11">
              <a
                href={url}
                download={file.name}
                title={CHAT.download}
                aria-label={CHAT.download}
                data-testid="page-download"
              >
                <Download />
              </a>
            </Button>
            <Button
              variant="ghost"
              size="icon"
              className="size-11"
              title={CHAT.close}
              aria-label={CHAT.close}
              onClick={() => setOpen(false)}
              data-testid="page-close"
            >
              <X />
            </Button>
          </header>
          <iframe
            src={`${url}?view=page`}
            title={title}
            sandbox="allow-scripts"
            className="min-h-0 w-full flex-1 bg-white"
            data-testid="page-frame"
          />
        </DialogContent>
      </Dialog>
    </>
  );
}

interface Props {
  files: Attachment[] | null | undefined;
  testID?: string;
}

export function Files({ files, testID = "msg-files" }: Props) {
  const { actions } = useChat();
  if (!files || !files.length || !actions) return null;
  const images = files.filter((f) => kindOf(f) === "image");
  const rest = files.filter((f) => kindOf(f) !== "image");
  return (
    <div className="flex flex-col gap-1.5" data-testid={testID}>
      {images.length ? (
        <div
          className={cn(
            "grid gap-1.5",
            images.length > 1 ? "grid-cols-2 sm:max-w-md" : "max-w-sm",
          )}
        >
          {images.map((f) => (
            <a
              key={f.id}
              href={actions.fileUrl(f.id)}
              target="_blank"
              rel="noopener noreferrer"
              className="block w-fit max-w-full overflow-clip rounded-(--radius-control) border border-border"
              data-testid={`file-${f.name}`}
            >
              <img
                src={actions.fileUrl(f.id)}
                alt={f.name}
                loading="lazy"
                className="h-auto max-h-72 max-w-full bg-code object-contain"
              />
            </a>
          ))}
        </div>
      ) : null}
      {rest.map((f) =>
        kindOf(f) === "audio" ? (
          <div
            key={f.id}
            className="flex max-w-md flex-col gap-1 rounded-(--radius-control) border border-border p-2"
            data-testid={`file-${f.name}`}
          >
            <div className="meta flex items-center gap-2 text-muted-foreground">
              <Mic className="size-3.5 text-primary" />
              <span className="min-w-0 flex-1 truncate">{f.name}</span>
              <span className="shrink-0">{sizeOf(f.size)}</span>
            </div>
            <audio
              controls
              preload="none"
              src={actions.fileUrl(f.id)}
              className="h-9 w-full"
            />
          </div>
        ) : kindOf(f) === "page" ? (
          <PageFile key={f.id} file={f} url={actions.fileUrl(f.id)} />
        ) : (
          <a
            key={f.id}
            href={actions.fileUrl(f.id)}
            download={f.name}
            title={CHAT.download}
            className="flex max-w-sm items-center gap-2 rounded-(--radius-control) border border-border px-2 py-1.5 hover:bg-accent"
            data-testid={`file-${f.name}`}
          >
            <FileText className="size-4 shrink-0 text-muted-foreground" />
            <span className="min-w-0 flex-1 truncate font-mono text-xs">
              {f.name}
            </span>
            <span className="meta shrink-0 text-muted-foreground">
              {sizeOf(f.size)}
            </span>
            <Download className="size-3.5 shrink-0 text-muted-foreground" />
          </a>
        ),
      )}
    </div>
  );
}
