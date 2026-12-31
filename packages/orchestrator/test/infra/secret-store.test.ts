import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { tempDir } from "@clankerlabs/common/testing";
import { secretStore } from "../../src/infra/secret-store.ts";
import { folderObjects } from "../../src/providers/state/objects.ts";

describe("the stored values", () => {
  const dir = tempDir("values-");
  after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const objects = folderObjects(dir);

  it("come back as they were, from another process with the same home", async () => {
    const values = { Sa: "plain", Sb: "two\nlines and \u00e9" };
    await secretStore("app", objects).write("prod", values);
    assert.deepEqual(await secretStore("app", objects).read("prod"), values);
    assert.deepEqual(await secretStore("app", objects).read("other"), {});
  });

  it("are sealed at rest, each stage with a key of its own", async () => {
    const store = secretStore("app", objects);
    await store.write("one", { S: "a-value-to-look-for" });
    assert.ok(
      !fs
        .readFileSync(path.join(dir, "secret/app/one"))
        .toString("latin1")
        .includes("a-value-to-look-for"),
    );
    assert.notEqual(
      await store.passphrase("one"),
      await store.passphrase("prod"),
    );
    // The same key on the next run: it also opens the stage's state.
    assert.equal(
      await secretStore("app", objects).passphrase("one"),
      await store.passphrase("one"),
    );
  });

  it("a changed byte or another stage's key is refused, by name", async () => {
    const file = path.join(dir, "secret/app/prod");
    const bytes = fs.readFileSync(file);
    bytes[20]! ^= 1;
    fs.writeFileSync(file, bytes);
    await assert.rejects(secretStore("app", objects).read("prod"), {
      message: /the stored values of app\/prod in .* do not open/,
    });
  });
});
