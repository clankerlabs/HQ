// The files an agent hands over with its answer (a page it made, a chart, a list): named in a block at the end of the
// answer, read here, and posted with it. The block itself never reaches the board.
import { readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { isSecretPath, redactCredentials } from "../board/diff-safety.ts";

/** The board's own limits of one file and of one message. */
const FILE_MAX_BYTES = 4 * 1024 * 1024;
const FILES_MAX = 10;

/** What a file is, by its ending; anything else is a download. Text is posted without the credentials in it. */
const TYPES: Readonly<Record<string, string>> = {
  html: "text/html",
  md: "text/markdown",
  txt: "text/plain",
  csv: "text/csv",
  json: "application/json",
  svg: "image/svg+xml",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  pdf: "application/pdf",
};

/** A file as the board takes it. */
export interface OutgoingFile {
  name: string;
  type: string;
  bytes: Buffer;
}

const BLOCK =
  /(?:^|\n)```files[ \t]*(?:\n([\s\S]*?)(?:\n?```[ \t]*(?=\n|$)|$)|$)/;

/** An answer without its block, and the files the block names: one path on each line. Also read while it is written. */
export function namedFiles(answer: string): { said: string; paths: string[] } {
  const block = BLOCK.exec(answer);
  if (!block) return { said: answer, paths: [] };
  const after = answer.slice(block.index + block[0].length);
  return {
    said: `${answer.slice(0, block.index)}${after}`.trimEnd(),
    paths: (block[1] ?? "")
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean),
  };
}

/** Why a file is not handed over, in words its reader understands. */
class FileRefused extends Error {}

function readOutgoing(named: string, folder: string): OutgoingFile {
  const name = path.basename(named);
  let file: string;
  try {
    file = realpathSync(path.resolve(folder, named));
  } catch {
    throw new FileRefused("it is not there");
  }
  // Where the file really is, links followed: an answer hands over what its agent made, never the rest of the machine.
  const inside = path.relative(realpathSync(folder), file);
  if (inside.startsWith("..") || path.isAbsolute(inside))
    throw new FileRefused("it is outside the working directory");
  if (isSecretPath(named) || isSecretPath(file))
    throw new FileRefused("it may hold a secret");
  const stats = statSync(file);
  if (!stats.isFile()) throw new FileRefused("it is not a file");
  if (!stats.size) throw new FileRefused("it is empty");
  if (stats.size > FILE_MAX_BYTES) throw new FileRefused("it is over 4 MB");
  const type =
    TYPES[path.extname(name).slice(1).toLowerCase()] ??
    "application/octet-stream";
  const bytes = readFileSync(file);
  const isText = /^text\/|json$|svg/.test(type);
  return {
    name,
    type,
    bytes: isText ? Buffer.from(redactCredentials(bytes.toString())) : bytes,
  };
}

/** The files an answer names, read from `folder`, and a line for each that cannot be handed over. */
export function outgoingFiles(
  paths: readonly string[],
  folder: string,
): { files: OutgoingFile[]; refused: string[] } {
  const files: OutgoingFile[] = [];
  const refused: string[] = [];
  for (const [i, named] of paths.entries()) {
    try {
      if (i >= FILES_MAX)
        throw new FileRefused(`an answer carries at most ${FILES_MAX} files`);
      files.push(readOutgoing(named, folder));
    } catch (e) {
      const why = e instanceof FileRefused ? e.message : "it cannot be read";
      refused.push(`Could not attach ${path.basename(named)}: ${why}.`);
    }
  }
  return { files, refused };
}
