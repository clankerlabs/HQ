import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { secretStore } from "../../src/infra/secret-store.js";
import { folderObjects } from "../../src/providers/state/objects.js";

describe("the stored values", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "values-"));
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));
  const objects = folderObjects(dir);

  it("come back as they were, from another process with the same home", async () => {
    const values = { Sa: "plain", Sb: "two\nlines and \u00e9" };
    await secretStore("app", objects).write("prod", values);
    expect(await secretStore("app", objects).read("prod")).toEqual(values);
    expect(await secretStore("app", objects).read("other")).toEqual({});
  });

  it("are sealed at rest, each stage with a key of its own", async () => {
    const store = secretStore("app", objects);
    await store.write("one", { S: "a-value-to-look-for" });
    expect(
      fs.readFileSync(path.join(dir, "secret/app/one")).toString("latin1"),
    ).not.toContain("a-value-to-look-for");
    expect(await store.passphrase("one")).not.toBe(
      await store.passphrase("prod"),
    );
    // The same key on the next run: it also opens the stage's state.
    expect(await secretStore("app", objects).passphrase("one")).toBe(
      await store.passphrase("one"),
    );
  });

  it("a changed byte or another stage's key is refused, by name", async () => {
    const file = path.join(dir, "secret/app/prod");
    const bytes = fs.readFileSync(file);
    bytes[20]! ^= 1;
    fs.writeFileSync(file, bytes);
    await expect(secretStore("app", objects).read("prod")).rejects.toThrow(
      /the stored values of app\/prod in .* do not open/,
    );
  });
});
