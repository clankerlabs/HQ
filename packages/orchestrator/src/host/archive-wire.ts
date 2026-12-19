import { createHash } from "node:crypto";
import { gunzipSync } from "node:zlib";

/**
 * THE ARCHIVE FORMAT the engine copies off a host and puts back on one: `hq gateway backup|restore`
 * (host/gateway-data.ts) and a pod checkpoint (container/checkpoint.ts). One format, so a person who
 * knows one knows the other:
 *
 *   - one gzip tar, at most `ARCHIVE_MAX_BYTES`, unpacking to at most `UNPACKED_MAX_BYTES`;
 *   - it crosses the host's runner as base64 between two marker lines, with its SHA-256 and length
 *     on a marker line before it. A runner hands back standard output and standard error as one
 *     text, so a stray line can land inside the archive: one that does not match its sum, or does not
 *     unpack, is refused before it is written anywhere. Nothing between the marker lines is logged
 *     (`archiveQuiet`): an archive holds sign-ins, a clone, a database;
 *   - going the other way it is a heredoc of base64 lines, and the host checks the same sum
 *     (`SUM256_SH`) before it changes anything;
 *   - written to a file on this machine, the file is new and 0600.
 */

/**
 * The most one archive carries: it crosses the runner as text in one piece, and a JavaScript
 * string ends a little over 500 MB (base64 makes 4 characters of 3 bytes).
 */
export const ARCHIVE_MAX_BYTES = 256 * 1024 * 1024;

/** The decompressed archive is at most this much larger than the limit (tar adds a header per file). */
export const UNPACKED_MAX_BYTES = 2 * ARCHIVE_MAX_BYTES;

const ARCHIVE_MARK = {
  sum: "@@HQ-SHA256@@",
  begin: "@@HQ-ARCHIVE-BEGIN@@",
  end: "@@HQ-ARCHIVE-END@@",
} as const;

/** `sum256 <file>` prints `<hex> <bytes>` of a file, on Linux and on macOS. */
export const SUM256_SH = `sum256() {
  if command -v sha256sum >/dev/null 2>&1; then h=$(sha256sum "$1"); else h=$(shasum -a 256 "$1"); fi
  echo "\${h%% *} $(wc -c < "$1" | tr -d ' ')"
}
`;

/** The lines that send `$1`, a file on the host, to the engine: its sum, then the archive. */
export const SEND_ARCHIVE_SH = `send_archive() {
  echo "${ARCHIVE_MARK.sum} $(sum256 "$1")"
  echo "${ARCHIVE_MARK.begin}"
  base64 < "$1"
  echo "${ARCHIVE_MARK.end}"
}
`;

export const sha256 = (bytes: Buffer): string =>
  createHash("sha256").update(bytes).digest("hex");

/** `<hex> <bytes>`: what `sum256` prints for the same bytes. */
export const sumLine = (bytes: Buffer): string =>
  `${sha256(bytes)} ${bytes.length}`;

/** The archive as base64 lines, for a quoted heredoc. */
export function base64Lines(bytes: Buffer): string {
  return (bytes.toString("base64").match(/.{1,76}/g) ?? []).join("\n");
}

/** Splits a script's output into its marker lines; the archive lines are joined apart. */
export function readMarks(output: string): {
  has: (mark: string) => boolean;
  value: (mark: string) => string | undefined;
  archive: string | undefined;
} {
  const lines = output.split("\n");
  const begin = lines.indexOf(ARCHIVE_MARK.begin);
  const end = lines.indexOf(ARCHIVE_MARK.end, begin + 1);
  const archive =
    begin >= 0 && end > begin
      ? lines.slice(begin + 1, end).join("")
      : undefined;
  const value = (mark: string) =>
    lines
      .find((l) => l === mark || l.startsWith(`${mark} `))
      ?.slice(mark.length)
      .trim();
  return { has: (m) => value(m) !== undefined, value, archive };
}

/** A log that never shows the archive's lines, nor a marker line. */
export function archiveQuiet(
  log: (line: string) => void,
): (line: string) => void {
  let inside = false;
  return (line) => {
    if (line === ARCHIVE_MARK.begin) inside = true;
    else if (line === ARCHIVE_MARK.end) inside = false;
    else if (!inside && !line.startsWith("@@HQ-")) log(line);
  };
}

export const sizeOf = (bytes: number): string =>
  bytes >= 1024 * 1024
    ? `${(bytes / 1024 / 1024).toFixed(1)} MiB`
    : `${Math.ceil(bytes / 1024)} KiB`;

/** The gzip magic: a file that does not start with it is no archive the engine wrote. */
export function isGzip(bytes: Buffer): boolean {
  return bytes.length > 2 && bytes[0] === 0x1f && bytes[1] === 0x8b;
}

/** True when `archive` is a whole gzip stream (it unpacks to the end, within the limit). */
export function unpacks(archive: Buffer): boolean {
  try {
    gunzipSync(archive, { maxOutputLength: UNPACKED_MAX_BYTES });
    return true;
  } catch {
    return false;
  }
}

/**
 * The archive a script sent, checked: its sum and length as the host printed them, gzip, whole.
 * Throws `damaged(expected, arrived)`'s message when it is not; undefined when none was sent.
 */
export function receivedArchive(
  out: ReturnType<typeof readMarks>,
  damaged: (expected: string, arrived: string) => string,
): Buffer | undefined {
  if (out.archive === undefined) return undefined;
  const archive = Buffer.from(out.archive, "base64");
  const expected = out.value(ARCHIVE_MARK.sum);
  const arrived = sumLine(archive);
  if (expected !== arrived || !isGzip(archive) || !unpacks(archive))
    throw new Error(damaged(expected ?? "no checksum", arrived));
  return archive;
}
