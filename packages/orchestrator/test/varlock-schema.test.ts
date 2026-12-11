import * as path from "node:path";
import { run, type Io } from "../src/cli.js";
import { renderVarlockSchema } from "../src/varlock-schema.js";
import { hostSecretNames, loadHostSpec } from "../src/host/engine.js";
import { fakeDeps } from "./helpers/fake-engine.js";
import { REPO_ROOT } from "./helpers/specs.js";

/** The schema names every credential a host reads and holds no value. */
const HOST = path.join(REPO_ROOT, "examples", ".hq", "hosts", "acme.yml");
const spec = () => loadHostSpec(HOST, fakeDeps().root);

describe("secrets schema (a varlock .env.schema of the host's credential names)", () => {
  it("lists every name the host reads, sensitive, with the conventional variable name", () => {
    const text = renderVarlockSchema(spec());
    expect(text).toContain("@defaultSensitive=true");
    for (const name of hostSecretNames(spec()))
      expect(text).toContain(
        `orchestrator secrets set ${name} --host ${spec().id}`,
      );
    expect(text).toMatch(/^CLOUDFLARE_API_TOKEN=$/m);
    // A name, never a value: every assignment is empty.
    expect(text.split("\n").filter((l) => /^[A-Z0-9_]+=/.test(l))).not.toEqual(
      [],
    );
    for (const l of text.split("\n").filter((l) => /^[A-Z0-9_]+=/.test(l)))
      expect(l).toMatch(/=$/);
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
    expect(await run(["secrets", "schema"], io)).toBe(2);
    expect(err.join("")).toMatch(/secrets schema needs --host/);
    expect(await run(["secrets", "schema", "--host", HOST], io)).toBe(0);
    expect(out.join("")).toContain("# @required @sensitive");
  });
});
