import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as path from "node:path";
import { run, type Io } from "../src/cli.ts";
import { renderVarlockSchema } from "../src/host/varlock-schema.ts";
import { hostSecretNames } from "../src/host/secrets.ts";
import { loadHostSpec } from "../src/host/spec-file.ts";
import { fakeDeps } from "./helpers/fake-engine.ts";
import { REPO_ROOT } from "./helpers/specs.ts";

/** The schema names every credential a host reads and holds no value. */
const HOST = path.join(REPO_ROOT, "examples", ".hq", "hosts", "acme.yml");
const spec = () => loadHostSpec(HOST, fakeDeps().root);

describe("secrets schema (a varlock .env.schema of the host's credential names)", () => {
  it("lists every name the host reads, sensitive, with the conventional variable name", () => {
    const text = renderVarlockSchema(spec());
    assert.ok(text.includes("@defaultSensitive=true"), text);
    for (const name of hostSecretNames(spec()))
      assert.ok(
        text.includes(`hq secrets set ${name} --host ${spec().id}`),
        text,
      );
    assert.match(text, /^CLOUDFLARE_API_TOKEN=$/m);
    // A name, never a value: every assignment is empty.
    assert.notDeepEqual(
      text.split("\n").filter((l) => /^[A-Z0-9_]+=/.test(l)),
      [],
    );
    for (const l of text.split("\n").filter((l) => /^[A-Z0-9_]+=/.test(l)))
      assert.match(l, /=$/);
  });

  it("is a verb: prints the schema, needs --host", async () => {
    const out: string[] = [];
    const err: string[] = [];
    const io: Io = {
      out: (s) => out.push(s),
      err: (s) => err.push(s),
      env: {} as NodeJS.ProcessEnv,
      engineDeps: fakeDeps(),
    };
    assert.equal(await run(["secrets", "schema"], io), 2);
    assert.match(err.join(""), /secrets schema needs --host/);
    assert.equal(await run(["secrets", "schema", "--host", HOST], io), 0);
    assert.ok(out.join("").includes("# @required @sensitive"));
  });
});
