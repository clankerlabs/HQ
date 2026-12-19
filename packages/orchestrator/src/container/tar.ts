import * as fs from "node:fs";
import * as path from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";

/**
 * The two tar streams of `pod run` (container/run.ts), written and read here rather than by the
 * machine's `tar`: GNU tar and the BSD tar of a Mac differ in flags and in what they add (a Mac's
 * extended attributes), and what comes BACK from a pod is not trusted.
 *
 *   packTree     this machine's files → a gzipped POSIX (pax) archive the pod's GNU tar extracts:
 *                regular files and symbolic links only, a name or a link target longer than the
 *                ustar fields (or not ASCII) in a pax `path`/`linkpath` record.
 *   unpackFiles  a gzipped archive from the pod → files under one folder. Only regular files are
 *                written (a directory entry is skipped, anything else refuses the whole archive),
 *                every name is checked to stay inside the folder, and the total is bounded.
 */

const BLOCK = 512;

export interface TarEntry {
  /** The path inside the archive, `/`-separated, relative. */
  path: string;
  kind: "file" | "symlink";
  /** Regular files: the permission bits (0644 or 0755). */
  mode: number;
  /** Regular files: the bytes. */
  data?: Buffer;
  /** Symbolic links: the target, as the link holds it. */
  target?: string;
}

const octal = (n: number, width: number): string =>
  n.toString(8).padStart(width - 1, "0");

function header(fields: {
  name: string;
  mode: number;
  size: number;
  type: string;
  linkname?: string;
}): Buffer {
  const b = Buffer.alloc(BLOCK);
  b.write(fields.name, 0, 100, "utf8");
  b.write(`${octal(fields.mode, 8)}\0`, 100, "ascii");
  b.write(`${octal(0, 8)}\0`, 108, "ascii");
  b.write(`${octal(0, 8)}\0`, 116, "ascii");
  b.write(`${octal(fields.size, 12)}\0`, 124, "ascii");
  b.write(`${octal(0, 12)}\0`, 136, "ascii");
  b.write(fields.type, 156, "ascii");
  if (fields.linkname) b.write(fields.linkname, 157, 100, "utf8");
  b.write("ustar\0", 257, "ascii");
  b.write("00", 263, "ascii");
  // The checksum is summed with its own field as eight spaces.
  b.fill(" ", 148, 156);
  let sum = 0;
  for (const byte of b) sum += byte;
  b.write(`${octal(sum, 7)}\0 `, 148, "ascii");
  return b;
}

const pad = (n: number): Buffer => Buffer.alloc((BLOCK - (n % BLOCK)) % BLOCK);

/** One pax record, `<length> <key>=<value>\n`, whose length counts its own digits. */
function paxRecord(key: string, value: string): string {
  const body = ` ${key}=${value}\n`;
  const bytes = Buffer.byteLength(body);
  let len = bytes + String(bytes).length;
  if (String(len).length !== String(bytes).length)
    len = bytes + String(len).length;
  return `${len}${body}`;
}

/** Fits the ustar field as it is: printable ASCII, at most 100 bytes. */
const fitsUstar = (s: string): boolean => /^[\x20-\x7e]{1,100}$/.test(s);

/** A gzipped tar of the entries, in the order given. */
export function packTree(entries: readonly TarEntry[]): Buffer {
  const parts: Buffer[] = [];
  for (const e of entries) {
    const link = e.kind === "symlink" ? (e.target ?? "") : "";
    let pax = "";
    if (!fitsUstar(e.path)) pax += paxRecord("path", e.path);
    if (link && !fitsUstar(link)) pax += paxRecord("linkpath", link);
    // The ustar fields keep a printable stand-in: a reader without pax still gets a file.
    const short = (s: string) =>
      s.replace(/[^\x20-\x7e]/g, "_").slice(-100) || "_";
    if (pax) {
      const data = Buffer.from(pax, "utf8");
      parts.push(
        header({
          name: short(`PaxHeaders/${e.path}`),
          mode: 0o644,
          size: data.length,
          type: "x",
        }),
        data,
        pad(data.length),
      );
    }
    const size = e.kind === "file" ? (e.data?.length ?? 0) : 0;
    parts.push(
      header({
        name: fitsUstar(e.path) ? e.path : short(e.path),
        mode: e.kind === "file" ? e.mode : 0o777,
        size,
        type: e.kind === "file" ? "0" : "2",
        linkname: link ? (fitsUstar(link) ? link : short(link)) : undefined,
      }),
    );
    if (e.kind === "file" && e.data) parts.push(e.data, pad(e.data.length));
  }
  parts.push(Buffer.alloc(BLOCK * 2));
  return gzipSync(Buffer.concat(parts), { level: 6 });
}

/** Why an archive from a pod was refused. */
export class ArchiveRefused extends Error {
  override name = "ArchiveRefused";
}

/** A name from a pod's archive, made relative and checked to stay where it is put. */
function safeRelative(name: string): string {
  const clean = name.replace(/^\.\//, "");
  if (
    clean === "" ||
    clean.includes("\0") ||
    clean.startsWith("/") ||
    /^[A-Za-z]:/.test(clean) ||
    clean.includes("\\") ||
    clean.split("/").some((s) => s === ".." || s === "")
  )
    throw new ArchiveRefused(
      `the archive names \`${name}\`, outside its folder`,
    );
  return clean;
}

const field = (b: Buffer, at: number, len: number): string => {
  const raw = b.subarray(at, at + len);
  const end = raw.indexOf(0);
  return raw.subarray(0, end === -1 ? len : end).toString("utf8");
};
const num = (b: Buffer, at: number, len: number): number => {
  const s = field(b, at, len).trim();
  return s === "" ? 0 : parseInt(s, 8);
};

function paxPath(data: Buffer): string | undefined {
  let found: string | undefined;
  let i = 0;
  const text = data.toString("utf8");
  while (i < text.length) {
    const space = text.indexOf(" ", i);
    if (space === -1) break;
    const len = Number(text.slice(i, space));
    if (!Number.isInteger(len) || len <= 0) break;
    const record = text.slice(space + 1, i + len - 1);
    const eq = record.indexOf("=");
    if (eq > 0 && record.slice(0, eq) === "path") found = record.slice(eq + 1);
    i += len;
  }
  return found;
}

/**
 * Writes the regular files of a gzipped archive under `dest` and answers their relative paths.
 * Refuses (before writing anything) an entry that is not a file or a directory, a name outside
 * `dest`, and more than `maxBytes` in all.
 */
export function unpackFiles(
  gz: Buffer,
  dest: string,
  maxBytes: number,
): string[] {
  const tar = gunzipSync(gz, { maxOutputLength: maxBytes + 64 * BLOCK * 1024 });
  const files: { rel: string; data: Buffer }[] = [];
  let total = 0;
  let off = 0;
  let longName: string | undefined;
  while (off + BLOCK <= tar.length) {
    const h = tar.subarray(off, off + BLOCK);
    if (h.every((x) => x === 0)) break;
    const size = num(h, 124, 12);
    const type = String.fromCharCode(h[156] ?? 0);
    const data = tar.subarray(off + BLOCK, off + BLOCK + size);
    off += BLOCK + size + ((BLOCK - (size % BLOCK)) % BLOCK);
    if (type === "x") {
      longName = paxPath(data) ?? longName;
      continue;
    }
    if (type === "L") {
      longName = field(data, 0, data.length);
      continue;
    }
    if (type === "g") continue;
    const prefix = field(h, 345, 155);
    const name =
      longName ?? (prefix ? `${prefix}/${field(h, 0, 100)}` : field(h, 0, 100));
    longName = undefined;
    if (type === "5") continue;
    if (type !== "0" && type !== "\0")
      throw new ArchiveRefused(
        `the archive holds \`${name}\`, which is not a regular file (type ${JSON.stringify(type)})`,
      );
    total += size;
    if (total > maxBytes)
      throw new ArchiveRefused(`the archive holds more than ${maxBytes} bytes`);
    files.push({ rel: safeRelative(name), data: Buffer.from(data) });
  }
  for (const f of files) {
    const out = path.join(dest, ...f.rel.split("/"));
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, f.data, { mode: 0o644 });
  }
  return files.map((f) => f.rel);
}
