import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as fs from "node:fs";
import * as path from "node:path";
import * as yaml from "yaml";
import { tempDir } from "@clankerlabs/common/testing";
import { renderWritten } from "../src/init/render.ts";
import { run, type Io } from "../src/cli.ts";
import { callerPins } from "../src/doctor/doctor.ts";
import { UNPINNED } from "../src/init/init.ts";
import {
  initWorkflow,
  renderWorkflow,
  WORKFLOW_FILE,
} from "../src/init/init-workflow.ts";
import { REPLICA } from "../src/replica/replica.ts";

/**
 * `init workflow` writes the host's caller once, so nobody copies it out of the quickstart by hand.
 * The acceptance: what it writes is the file `doctor` reads as one pin on both lines, with the host
 * the fleet file names, and a refusal leaves nothing behind.
 */
const SHA = "0123456789abcdef0123456789abcdef01234567";
const tmp = () => tempDir("init-workflow-");
const read = (dir: string) =>
  fs.readFileSync(path.join(dir, WORKFLOW_FILE), "utf8");

interface Caller {
  on: { workflow_dispatch: { inputs: { action: { options: string[] } } } };
  jobs: Record<
    string,
    {
      uses: string;
      with: Record<string, string>;
      secrets: Record<string, string>;
    }
  >;
}

describe("init workflow", () => {
  it("writes the caller with one commit on both pins, the release beside each, and the host relative to the fleet file", () => {
    const dir = tmp();
    const r = initWorkflow({ dir, host: "acme", ref: SHA, release: "v3.2.1" });
    assert.equal(r.ok, true);
    assert.deepEqual(r.written, [WORKFLOW_FILE]);
    const text = read(dir);
    const doc = yaml.parse(text) as Caller;
    const job = Object.values(doc.jobs)[0]!;
    assert.equal(
      job.uses,
      `${REPLICA.engineRepository}/.github/workflows/orchestrator-deploy.yml@${SHA}`,
    );
    assert.equal(job.with.orchestrator_ref, SHA);
    assert.equal(job.with.host, "./hosts/acme.yml");
    assert.deepEqual(Object.keys(job.secrets), ["REPLICATOR_STATE_TOKEN"]);
    assert.deepEqual(
      ["provision", "host-up", "secrets-inbox-open"].filter(
        (x) => !doc.on.workflow_dispatch.inputs.action.options.includes(x),
      ),
      [],
    );
    assert.equal(text.match(/# v3\.2\.1$/gm)?.length, 2);
    // `doctor` reads it back as one pin.
    assert.deepEqual(callerPins(dir), { uses: [SHA], refs: [SHA] });
  });

  it("writes the placeholder `doctor` names when no commit is known, and says to pin it", () => {
    const dir = tmp();
    const r = initWorkflow({ dir, host: "acme" });
    assert.equal(r.ok, true);
    assert.deepEqual(callerPins(dir), { uses: [UNPINNED], refs: [UNPINNED] });
    assert.doesNotMatch(read(dir), /#\s*v/);
    assert.ok(r.next[0]?.includes(UNPINNED));
  });

  it("names the host spec and the fleet file that are missing, and not the ones that exist", () => {
    const dir = tmp();
    fs.mkdirSync(path.join(dir, ".hq", "hosts"), { recursive: true });
    fs.writeFileSync(path.join(dir, ".hq", "hosts", "acme.yml"), "id: acme\n");
    const r = initWorkflow({ dir, host: "acme", ref: SHA });
    assert.ok(!r.next.join("\n").includes("init host"));
    assert.ok(r.next.join("\n").includes("init fleet --host acme"));
    const bare = initWorkflow({ dir: tmp(), host: "acme", ref: SHA });
    assert.ok(bare.next.join("\n").includes("init host --id acme"));
  });

  it("never overwrites, and refuses a bad host or a ref that is not a commit, writing nothing", () => {
    const dir = tmp();
    assert.equal(initWorkflow({ dir, host: "acme", ref: SHA }).ok, true);
    const before = read(dir);
    const again = initWorkflow({ dir, host: "other", ref: SHA });
    assert.equal(again.ok, false);
    assert.ok(renderWritten(again).includes("refusing to overwrite"));
    assert.equal(read(dir), before);

    const empty = tmp();
    for (const bad of [
      { host: undefined, ref: SHA },
      { host: "Acme", ref: SHA },
      { host: "acme", ref: "main" },
    ]) {
      const r = initWorkflow({ dir: empty, ...bad });
      assert.equal(r.ok, false);
      assert.ok(r.errors.length > 0);
    }
    assert.equal(fs.existsSync(path.join(empty, ".github")), false);
  });

  it("the CLI pins from --ref, and the text is the template's", async () => {
    const dir = tmp();
    const out: string[] = [];
    const err: string[] = [];
    const io: Io = {
      out: (s) => out.push(s),
      err: (s) => err.push(s),
      env: {},
    };
    const code = await run(
      [
        "init",
        "workflow",
        "--host",
        "acme",
        "--dir",
        dir,
        "--ref",
        SHA,
        "--release",
        "v9.9.9",
      ],
      io,
    );
    assert.deepEqual(err, []);
    assert.equal(code, 0);
    assert.ok(out.join("\n").includes(`wrote ${WORKFLOW_FILE}`));
    assert.equal(
      read(dir),
      renderWorkflow({ host: "acme", ref: SHA, release: "v9.9.9" }),
    );
  });
});
