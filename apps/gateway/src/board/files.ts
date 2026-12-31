// The files of a board: what it knows of each, and its bytes in rows under the store's value limit.
import type { Identity } from "@vercel/board";
import type { Store } from "./store.ts";
import { badRequest, HttpError, notFound } from "./support.ts";
import type { Tables } from "./tables.ts";
import type { Attachment } from "./types.ts";

const MB = 1024 * 1024;
/** The most a file posted in one request may be, and the most a sync's import may bring. */
export const UPLOAD_BYTES_MAX = 4 * MB;
export const IMPORT_BYTES_MAX = 25 * MB;
const CHUNK_BYTES = MB;
const ATTACHMENT_ID =
  /^(?:[A-Za-z0-9_-]{22}|att_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;
const MEDIA_TYPE = /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/;

type Principal = Identity["principal"];

/** 128 random bits, drawn again when they would start with `-`, which a command line reads as a flag. */
function newId(): string {
  for (;;) {
    const id = Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString(
      "base64url",
    );
    if (!id.startsWith("-")) return id;
  }
}
/** `shot.png`, as the board stores a name: no paths, no control characters. */
function fileName(name: string | null): string {
  const bare = (name ?? "").split(/[\\/]/).at(-1) ?? "";
  const named =
    bare
      .replace(/\p{Cc}/gu, "")
      .trim()
      .slice(0, 255) || "file";
  if (named.startsWith("."))
    throw badRequest(
      `attachment names can't start with a dot: ${JSON.stringify(named)}`,
      "invalid_attachment",
    );
  if (/[\p{Cf}\u2028\u2029]/u.test(named))
    throw badRequest(
      `attachment names can't hold invisible formatting characters: ${JSON.stringify(named)}`,
      "invalid_attachment",
    );
  return named;
}
/** `image/png`, or `application/octet-stream` when the type is not one. */
function mediaType(type: string | null): string {
  const value = (type ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
  return MEDIA_TYPE.test(value) && value.length <= 255
    ? value
    : "application/octet-stream";
}

export function createFiles({
  store,
  tables,
  chunkBytes = CHUNK_BYTES,
}: {
  readonly store: Store;
  readonly tables: Tables;
  readonly chunkBytes?: number;
}) {
  /** A file `principal` may have, which is one it uploaded or one a message it can read carries: a 404 for any other, as if there were none. */
  function find({ id: owner, access }: Principal, id: string): Attachment {
    const missing = notFound(`no attachment: ${id}`, "attachment_not_found");
    const found = ATTACHMENT_ID.test(id)
      ? store.first<Attachment & { uploadedBy: string | null }>(
          "select id, name, type, size, uploaded_by as uploadedBy from board_files where id = ?",
          id,
        )
      : undefined;
    if (!found) throw missing;
    const { uploadedBy, ...file } = found;
    if (
      !access.readsAll &&
      uploadedBy !== owner &&
      !tables
        .withAttachment(id)
        .some((message) => access.readable(message.channel))
    )
      throw missing;
    return file;
  }
  return {
    find,
    findAll: (
      principal: Principal,
      ids: readonly string[] = [],
    ): Attachment[] => [...new Set(ids)].map((id) => find(principal, id)),
    save(
      bytes: Uint8Array,
      {
        name,
        type,
        uploadedBy,
      }: {
        readonly name: string | null;
        readonly type: string | null;
        readonly uploadedBy: string;
      },
      max: number,
    ): Attachment {
      if (bytes.byteLength === 0) throw badRequest("the file is empty");
      if (bytes.byteLength > max)
        throw new HttpError(
          413,
          "too_large",
          `attachments are at most ${max / MB} MB`,
        );
      const file: Attachment = {
        id: newId(),
        name: fileName(name),
        type: mediaType(type),
        size: bytes.byteLength,
      };
      const chunks = Math.ceil(file.size / chunkBytes);
      for (let seq = 0; seq < chunks; seq++)
        store.rows(
          "insert into board_file_chunks (id, seq, data) values (?, ?, ?)",
          file.id,
          seq,
          bytes.slice(seq * chunkBytes, (seq + 1) * chunkBytes),
        );
      store.rows(
        "insert into board_files (id, name, type, size, uploaded_by, chunks) values (?, ?, ?, ?, ?, ?)",
        file.id,
        file.name,
        file.type,
        file.size,
        uploadedBy,
        chunks,
      );
      return file;
    },
    read({ id, size }: Attachment): Uint8Array {
      const out = new Uint8Array(size);
      let at = 0;
      for (const { data } of store.rows<{ data: ArrayBuffer | Uint8Array }>(
        "select data from board_file_chunks where id = ? order by seq",
        id,
      )) {
        const part = new Uint8Array(data);
        out.set(part, at);
        at += part.byteLength;
      }
      return out;
    },
  };
}
export type Files = ReturnType<typeof createFiles>;
