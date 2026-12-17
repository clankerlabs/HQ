import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as yaml from "yaml";
import { run, type Io } from "../src/cli.js";
import { callerPins } from "../src/doctor.js";
import { UNPINNED } from "../src/init.js";
import {
  initWorkflow,
  renderInitWorkflow,
  renderWorkflow,
  WORKFLOW_FILE,
} from "../src/init-workflow.js";
import { REPLICA } from "../src/replica.js";

/**
 * `init workflow` writes the host's caller once, so nobody copies it out of the quickstart by hand.
 * The acceptance: what it writes is the file `doctor` reads as one pin on both lines, with the host
 * the fleet file names, and a refusal leaves nothing behind.
 */
const SHA = "0123456789abcdef0123456789abcdef01234567";
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "init-workflow-"));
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
    expect(r.ok).toBe(true);
    expect(r.written).toEqual([WORKFLOW_FILE]);
    const text = read(dir);
    const doc = yaml.parse(text) as Caller;
    const job = Object.values(doc.jobs)[0]!;
    expect(job.uses).toBe(
      `${REPLICA.engineRepository}/.github/workflows/orchestrator-deploy.yml@${SHA}`,
    );
    expect(job.with.orchestrator_ref).toBe(SHA);
    expect(job.with.host).toBe("./hosts/acme.yml");
    expect(Object.keys(job.secrets)).toEqual(["REPLICATOR_STATE_TOKEN"]);
    expect(doc.on.workflow_dispatch.inputs.action.options).toEqual(
      expect.arrayContaining(["provision", "host-up", "secrets-inbox-open"]),
    );
    expect(text.match(/# v3\.2\.1$/gm)).toHaveLength(2);
    // `doctor` reads it back as one pin.
    expect(callerPins(dir)).toEqual({ uses: [SHA], refs: [SHA] });
  });

  it("writes the placeholder `doctor` names when no commit is known, and says to pin it", () => {
    const dir = tmp();
    const r = initWorkflow({ dir, host: "acme" });
    expect(r.ok).toBe(true);
    expect(callerPins(dir)).toEqual({ uses: [UNPINNED], refs: [UNPINNED] });
    expect(read(dir)).not.toMatch(/#\s*v/);
    expect(r.next[0]).toContain(UNPINNED);
  });

  it("names the host spec and the fleet file that are missing, and not the ones that exist", () => {
    const dir = tmp();
    fs.mkdirSync(path.join(dir, ".hq", "hosts"), { recursive: true });
    fs.writeFileSync(path.join(dir, ".hq", "hosts", "acme.yml"), "id: acme\n");
    const r = initWorkflow({ dir, host: "acme", ref: SHA });
    expect(r.next.join("\n")).not.toContain("init host");
    expect(r.next.join("\n")).toContain("init fleet --host acme");
    const bare = initWorkflow({ dir: tmp(), host: "acme", ref: SHA });
    expect(bare.next.join("\n")).toContain("init host --id acme");
  });

  it("never overwrites, and refuses a bad host or a ref that is not a commit, writing nothing", () => {
    const dir = tmp();
    expect(initWorkflow({ dir, host: "acme", ref: SHA }).ok).toBe(true);
    const before = read(dir);
    const again = initWorkflow({ dir, host: "other", ref: SHA });
    expect(again.ok).toBe(false);
    expect(renderInitWorkflow(again)).toContain("refusing to overwrite");
    expect(read(dir)).toBe(before);

    const empty = tmp();
    for (const bad of [
      { host: undefined, ref: SHA },
      { host: "Acme", ref: SHA },
      { host: "acme", ref: "main" },
    ]) {
      const r = initWorkflow({ dir: empty, ...bad });
      expect(r.ok).toBe(false);
      expect(r.errors.length).toBeGreaterThan(0);
    }
    expect(fs.existsSync(path.join(empty, ".github"))).toBe(false);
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
    expect(err).toEqual([]);
    expect(code).toBe(0);
    expect(out.join("\n")).toContain(`wrote ${WORKFLOW_FILE}`);
    expect(read(dir)).toBe(
      renderWorkflow({ host: "acme", ref: SHA, release: "v9.9.9" }),
    );
  });
});
