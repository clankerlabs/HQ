import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { tempDir } from "@clankerlabs/common/testing";
import { namedFiles, outgoingFiles } from "../src/agent/answer-files.ts";

test("the block of files is taken out of an answer, whole or while it is written", () => {
  assert.deepEqual(namedFiles("Done.\n\n```files\na.html\n b.csv \n```"), {
    said: "Done.",
    paths: ["a.html", "b.csv"],
  });
  assert.equal(namedFiles("Done.\n\n```files").said, "Done.");
  assert.equal(namedFiles("Done.\n\n```files\na.ht").said, "Done.");
  assert.equal(
    namedFiles("Before\n```files\na\n```\nAfter").said,
    "Before\nAfter",
  );
  const other = "Run\n```sh\ncat files\n```";
  assert.deepEqual(namedFiles(other), { said: other, paths: [] });
});

test("an answer hands over what its agent made in its folder, and says why not of the rest", () => {
  const root = tempDir("answer-files-");
  const folder = path.join(root, "work");
  mkdirSync(path.join(folder, "sub"), { recursive: true });
  const key = `ghp_${"a1B2".repeat(9)}`;
  writeFileSync(path.join(folder, "page.html"), `<p>${key}</p>`);
  writeFileSync(path.join(folder, "data.bin"), Buffer.from([0, 255, 1]));
  writeFileSync(path.join(folder, ".env"), "A=1");
  writeFileSync(path.join(folder, "empty.txt"), "");
  writeFileSync(path.join(folder, "big.txt"), Buffer.alloc(4 * 1024 ** 2 + 1));
  writeFileSync(path.join(root, "outside.txt"), "x");
  symlinkSync(path.join(root, "outside.txt"), path.join(folder, "link.txt"));
  const { files, refused } = outgoingFiles(
    [
      "page.html",
      path.join(folder, "data.bin"),
      ".env",
      "empty.txt",
      "big.txt",
      "../outside.txt",
      "link.txt",
      "sub",
      "gone.txt",
    ],
    folder,
  );
  assert.deepEqual(
    files.map(({ name, type }) => [name, type]),
    [
      ["page.html", "text/html"],
      ["data.bin", "application/octet-stream"],
    ],
  );
  assert.ok(!files[0]!.bytes.toString().includes(key), "no credential in it");
  assert.deepEqual([...files[1]!.bytes], [0, 255, 1]);
  assert.deepEqual(refused, [
    "Could not attach .env: it may hold a secret.",
    "Could not attach empty.txt: it is empty.",
    "Could not attach big.txt: it is over 4 MB.",
    "Could not attach outside.txt: it is outside the working directory.",
    "Could not attach link.txt: it is outside the working directory.",
    "Could not attach sub: it is not a file.",
    "Could not attach gone.txt: it is not there.",
  ]);
  const many = outgoingFiles(Array(11).fill("page.html"), folder);
  assert.equal(many.files.length, 10);
  assert.match(many.refused[0]!, /at most 10 files/);
});
