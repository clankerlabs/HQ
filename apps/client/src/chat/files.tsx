// src/chat/files.tsx -- the files on a message (the board's attachments):
// images shown in place, sound played in place, anything else as a download.

import { Download, FileText, Mic } from "lucide-react";

import { cn } from "@clankerlabs/common/ui";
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

const kindOf = (f: { type: string }): "image" | "audio" | "file" =>
  String(f.type).startsWith("image/")
    ? "image"
    : String(f.type).startsWith("audio/")
      ? "audio"
      : "file";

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
