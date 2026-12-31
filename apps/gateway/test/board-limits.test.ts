// The protocol's size limits, files that span chunks, and what the board object states as its own
// (the member grant), checked over the Node seam.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import type { GatewayError } from "@clankerlabs/coordinator/client/http";
import { serveBoard } from "./board-http.ts";
import { MEMBER_CAN } from "../src/board/object.ts";
import { BOARD_NAME_RE } from "../src/board/registry.ts";

const live: { close: () => Promise<unknown> }[] = [];
after(async () => {
  for (const one of live) await one.close();
});
const start = async (options?: { chunkBytes: number }) => {
  const board = await serveBoard({ name: "limits", options });
  live.push(board);
  return board;
};
const refused = async (promise: Promise<unknown>): Promise<GatewayError> => {
  try {
    await promise;
  } catch (error) {
    return error as GatewayError;
  }
  assert.fail("expected a refusal");
};

test("a board gives a member read, post, react and label, and names are lower-case letters, digits and dashes", () => {
  assert.deepEqual([...MEMBER_CAN], ["read", "post", "react", "label"]);
  assert.ok(BOARD_NAME_RE.test("a-board-1"));
  assert.ok(!BOARD_NAME_RE.test("-nope"));
  assert.ok(!BOARD_NAME_RE.test("a".repeat(64)));
});

test("a file spanning many chunks comes back byte for byte", async () => {
  const board = await start({ chunkBytes: 1000 });
  const alice = board.as("alice");
  const bytes = randomBytes(10_500);
  const attachment = await alice.upload({
    data: bytes,
    name: "many.bin",
    type: "application/octet-stream",
  });
  const posted = await alice.post("dev/files", {
    text: "a file",
    attachments: [attachment.id],
  });
  assert.equal(posted.attachments[0]!.id, attachment.id);
  const chunks = board.seam.exec(
    "select count(*) as n from board_file_chunks where id = ?",
    attachment.id,
  );
  assert.ok(Number(chunks[0]!.n) >= 11, `stored in ${chunks[0]!.n} chunks`);
  const back = Buffer.from(
    await (await alice.download(attachment.id)).arrayBuffer(),
  );
  assert.ok(back.equals(bytes));
});

test("a file over 4 MiB is refused, one at the limit is taken", async () => {
  const board = await start();
  const alice = board.as("alice");
  const error = await refused(
    alice.upload({
      data: new Uint8Array(4 * 1024 * 1024 + 1),
      name: "big.bin",
      type: "application/octet-stream",
    }),
  );
  // The client sends what is over the direct limit by way of a direct upload, which this board does not offer: it says the limit.
  assert.equal(error.status, 501);
  assert.equal(error.code, "no_direct_uploads");
  assert.match(error.message, /at most 4 MB/);
  const ok = await alice.upload({
    data: new Uint8Array(4 * 1024 * 1024),
    name: "edge.bin",
    type: "application/octet-stream",
  });
  assert.equal(ok.size, 4 * 1024 * 1024);
});

test("a message is at most 10,000 characters and carries at most 10 files", async () => {
  const board = await start();
  const alice = board.as("alice");
  const long = await refused(
    alice.post("dev/limits", { text: "x".repeat(10_001) }),
  );
  assert.equal(long.status, 400);
  await alice.post("dev/limits", { text: "x".repeat(10_000) });
  const files = [];
  for (let i = 0; i < 11; i++)
    files.push(
      (
        await alice.upload({
          data: new Uint8Array([i]),
          name: `f${i}.bin`,
          type: "application/octet-stream",
        })
      ).id,
    );
  const many = await refused(
    alice.post("dev/limits", { text: "files", attachments: files }),
  );
  assert.equal(many.status, 400);
  await alice.post("dev/limits", {
    text: "files",
    attachments: files.slice(0, 10),
  });
});
