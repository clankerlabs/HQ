// `hq ready` in every layout a platform starts a session in, with no hook run in any of them: the HQ alone,
// the repositories side by side, the session above them or in a repository beside the HQ, an old snapshot,
// a repository the sandbox may not clone. The engine and the setup script are fakes; the layouts are real.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { standIn, tempDir } from "@clankerlabs/common/testing";

const HQ = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "bin",
  "hq.mjs",
);
const base = realpathSync(tempDir("hq-ready-"));
after(() => rmSync(base, { recursive: true, force: true }));
const asRoot = process.getuid?.() === 0;

// The engine: it needs the HQ's `node_modules`, finds the fleet file upwards and reports what is on the disk.
const ENGINE = `
const fs = require("node:fs"), path = require("node:path");
let root = process.cwd();
while (!fs.existsSync(path.join(root, ".hq", "factory.yml"))) {
  if (root === path.dirname(root)) { console.error("no fleet file"); process.exit(2); }
  root = path.dirname(root);
}
if (!fs.existsSync(path.join(root, "node_modules"))) {
  console.error("node:internal/modules/esm/resolve:873\\nError [ERR_MODULE_NOT_FOUND]: Cannot find package 'yaml' imported from /hq/packages/orchestrator/src/cli.ts");
  process.exit(1);
}
const repos = [{ name: "hq", dir: root, hq: true }];
for (const [name, secrets] of [["api", ["API_KEY"]], ["web", []]]) {
  const dir = path.join(path.dirname(root), name);
  repos.push({ name, url: path.join(path.dirname(root), "remote", name), dir,
    present: fs.existsSync(path.join(dir, ".git")),
    env: { file: ".env.local", secrets, minted: [], swapped: [] } });
}
import(${JSON.stringify(new URL("fleet.ts", import.meta.url).href)}).then(({ fleet }) =>
  console.log(JSON.stringify(fleet({ root: path.join(root, ".hq"), repos }))));
`;
// The setup script: it sets up what is there and leaves the rest, and keeps the record the real one keeps.
const SCRIPT = `set -eu
top="$(cd "$(dirname "$0")/../.." && pwd)"; s="$HQ_SANDBOX_STATE"; mkdir -p "$s"
echo "\${1:-full}" >> "$s/calls"
[ "\${1:-}" != --start ] || exit 0
repos=""
for r in api web; do
  [ -d "$top/$r/.git" ] || git clone -q "$top/remote/$r" "$top/$r" 2>/dev/null || true
  if [ ! -d "$top/$r/.git" ]; then repos="$repos,{\\"name\\":\\"$r\\",\\"state\\":\\"left\\",\\"why\\":\\"not cloned\\"}"
  elif [ "$r" = api ] && [ -z "\${API_KEY:-}" ]; then repos="$repos,{\\"name\\":\\"$r\\",\\"state\\":\\"left\\",\\"why\\":\\"secrets\\"}"
  elif [ -e "$top/$r/broken" ]; then repos="$repos,{\\"name\\":\\"$r\\",\\"state\\":\\"failed\\",\\"why\\":\\"npm ci failed\\"}"
  else : > "$top/$r/.env.local"; repos="$repos,{\\"name\\":\\"$r\\",\\"state\\":\\"ok\\",\\"why\\":\\"\\"}"; fi
done
status=ok; case "$repos" in *failed*) status=failed ;; esac
printf '{"version":1,"status":"%s","script":"%s","pid":1,"error":"","updated":"","seconds":1,"steps":{},"warnings":[],"log":"%s/run.log","repos":[%s]}' "$status" "$(sha256sum < "$0" | cut -c1-64)" "$s" "\${repos#,}" > "$s/last.json"
`;
const engine = path.join(base, "engine.cjs");
writeFileSync(engine, ENGINE);
// \`pnpm install\` makes the folder the engine needs.
const bin = path.join(base, "bin");
mkdirSync(bin);
writeFileSync(path.join(bin, "pnpm"), "#!/bin/sh\nmkdir -p node_modules\n");
chmodSync(path.join(bin, "pnpm"), 0o755);

let n = 0;
/** A layout: the HQ and the named repositories side by side. */
function layout(repos: string[], { installed = false } = {}) {
  n += 1;
  const top = path.join(base, `l${n}`);
  for (const r of ["hq", ...repos])
    mkdirSync(path.join(top, r, ".git"), { recursive: true });
  mkdirSync(path.join(top, "hq", ".hq"));
  writeFileSync(path.join(top, "hq", ".hq", "factory.yml"), "");
  writeFileSync(path.join(top, "hq", ".hq", "sandbox-setup.sh"), SCRIPT);
  if (installed) mkdirSync(path.join(top, "hq", "node_modules"));
  const state = path.join(base, `s${n}`);
  return {
    top,
    state,
    calls: () => {
      const f = path.join(state, "calls");
      const text = existsSync(f) ? readFileSync(f, "utf8") : "";
      rmSync(f, { force: true });
      return text.split("\n").filter(Boolean);
    },
    ready(cwd: string, { args = [] as string[], env = {} } = {}) {
      const r = spawnSync(process.execPath, [HQ, "ready", "--json", ...args], {
        cwd: path.join(top, cwd),
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: `${bin}:${process.env.PATH}`,
          HQ_ORCHESTRATOR: engine,
          HQ_SANDBOX_STATE: state,
          CLAUDE_CODE_REMOTE: "true",
          API_KEY: "x",
          ...env,
        },
      });
      const report = r.stdout ? JSON.parse(r.stdout) : null;
      return { code: r.status, err: r.stderr, report };
    },
  };
}
const statesOf = (report: { repos: { name: unknown; state: unknown }[] }) =>
  Object.fromEntries(
    report.repos.map((r: { name: unknown; state: unknown }) => [
      r.name,
      r.state,
    ]),
  );
/** A report without what may differ between two layouts: the folders and what was done on the way. */
const plain = (
  { report }: { report: Record<string, unknown> },
  top: string,
) => {
  const { notes: _, ...rest } = report;
  return JSON.parse(
    JSON.stringify(rest)
      .replaceAll(top, "<top>")
      .replaceAll(/[^"]*\/s\d+\//g, "<state>/"),
  );
};
const sandbox = { skip: !asRoot && "the setup script runs as root" };

test(
  "the same layout gives the same answer wherever the session starts, with no hook run",
  sandbox,
  () => {
    const reports = ["hq", ".", "api", "hq/.hq"].map((cwd) => {
      const l = layout(["api", "web"]);
      const r = l.ready(cwd);
      assert.equal(r.code, 0, r.err);
      assert.deepEqual(l.calls(), ["full"]);
      return plain(r, l.top);
    });
    assert.equal(reports[0].ready, true);
    assert.deepEqual(statesOf(reports[0]), {
      hq: "ready",
      api: "ready",
      web: "ready",
    });
    for (const r of reports.slice(1)) assert.deepEqual(r, reports[0]);
  },
);

test(
  "the HQ alone: a repository the sandbox may not clone is named, with the step that adds it; then it is set up",
  sandbox,
  () => {
    const l = layout([]);
    const alone = l.ready("hq");
    assert.equal(alone.code, 0, alone.err);
    assert.equal(alone.report.ready, false);
    assert.deepEqual(statesOf(alone.report), {
      hq: "ready",
      api: "not-checked-out",
      web: "not-checked-out",
    });
    assert.match(
      alone.report.repos[1].next,
      /^add acme\/api to this session .*hq ready$/,
    );
    // The platform cloned them since: the next run sets them up, and the one after that only starts services.
    for (const r of ["api", "web"])
      mkdirSync(path.join(l.top, r, ".git"), { recursive: true });
    l.calls();
    assert.equal(l.ready("hq").report.ready, true);
    assert.deepEqual(l.calls(), ["full"]);
    assert.equal(l.ready("hq").report.ready, true);
    assert.deepEqual(l.calls(), ["--start"]);
  },
);

test(
  "the HQ alone: a repository added to the session while it runs is cloned and set up by the same command",
  sandbox,
  () => {
    const l = layout([]);
    l.ready("hq");
    l.calls();
    // Not added yet: nothing is run again for it.
    assert.equal(statesOf(l.ready("hq").report).web, "not-checked-out");
    assert.deepEqual(l.calls(), ["--start"]);
    // Added, and not cloned: git reaches it now.
    const remote = path.join(l.top, "remote", "web");
    spawnSync("git", ["init", "-q", "--bare", remote]);
    const checked = l.ready("hq", { args: ["--check"] }).report;
    assert.equal(statesOf(checked).web, "not-checked-out");
    assert.deepEqual(l.calls(), []);
    const { report } = l.ready("hq");
    assert.deepEqual(statesOf(report), {
      hq: "ready",
      api: "not-checked-out",
      web: "ready",
    });
    assert.match(report.notes.join(), /a repository can be cloned now/);
    assert.deepEqual(l.calls(), ["full"]);
  },
);

test(
  "a missing secret is named and never asked for in the conversation; once it is set the repository is set up",
  sandbox,
  () => {
    const l = layout(["api", "web"]);
    const { report, code } = l.ready(".", { env: { API_KEY: "" } });
    assert.equal(code, 0);
    assert.equal(statesOf(report).api, "missing-secret");
    assert.equal(statesOf(report).web, "ready");
    const api = report.repos.find((r: { name: string }) => r.name === "api");
    assert.match(api.why, /API_KEY/);
    assert.match(api.next, /never in the conversation/);
    assert.equal(l.ready(".").report.ready, true);
  },
);

test(
  "an old snapshot: a script that changed since it ran is run again, one that failed is not",
  sandbox,
  () => {
    const l = layout(["api", "web"]);
    l.ready("hq");
    l.calls();
    const script = path.join(l.top, "hq", ".hq", "sandbox-setup.sh");
    writeFileSync(script, `${SCRIPT}# newer\n`);
    writeFileSync(path.join(l.top, "web", "broken"), "");
    const r = l.ready("hq");
    assert.deepEqual(l.calls(), ["full"]);
    assert.equal(r.code, 1);
    assert.deepEqual(
      [statesOf(r.report).api, statesOf(r.report).web],
      ["ready", "failed"],
    );
    assert.match(r.report.repos[2].why, /npm ci failed \(log: /);
    assert.equal(
      JSON.parse(readFileSync(path.join(l.state, "last.json"), "utf8")).script,
      createHash("sha256").update(readFileSync(script)).digest("hex"),
    );
    l.ready("hq");
    assert.deepEqual(l.calls(), ["--start"]);
  },
);

test("--check changes nothing: no package is installed and no script is run", () => {
  const l = layout(["api", "web"]);
  const bare = l.ready(".", { args: ["--check"] });
  assert.equal(bare.code, 1);
  assert.match(bare.report.why, /is here, and its packages are not installed/);
  assert.equal(existsSync(path.join(l.top, "hq", "node_modules")), false);
  const m = layout(["api", "web"], { installed: true });
  const r = m.ready(".", { args: ["--check"] });
  assert.equal(r.code, 0, r.err);
  assert.equal(statesOf(r.report).api, "not-set-up");
  assert.deepEqual(m.calls(), []);
});

test("outside a sandbox a checkout is all there is to be ready, unless --setup says to run the script", () => {
  const laptop = { env: { CLAUDE_CODE_REMOTE: "", API_KEY: "" } };
  const l = layout(["api"]);
  const { report } = l.ready("api", laptop);
  assert.equal(report.sandbox, null);
  assert.deepEqual(statesOf(report), {
    hq: "ready",
    api: "ready",
    web: "not-checked-out",
  });
  assert.deepEqual(l.calls(), []);
  if (!asRoot) return;
  const codex = layout(["api", "web"]);
  const env = { CLAUDE_CODE_REMOTE: "" };
  assert.equal(
    codex.ready("hq", { args: ["--setup"], env }).report.ready,
    true,
  );
  // From then on the script's own record says this is a sandbox.
  assert.equal(codex.ready("hq", { env }).report.sandbox.platform, "sandbox");
  assert.deepEqual(codex.calls(), ["full", "--start"]);
});

test("a wrong option is refused with the usage", () => {
  const l = layout([]);
  for (const args of [["--all"], ["--wait", "soon"], ["--check", "--setup"]])
    assert.equal(l.ready("hq", { args: standIn(args) }).code, 2);
});

test("an engine verb in a fresh copy of the HQ installs its packages once, or says how to", () => {
  const root = path.join(base, "fresh");
  cpSync(path.join(path.dirname(HQ), ".."), path.join(root, "packages", "hq"), {
    recursive: true,
    filter: (from) => path.basename(from) !== "node_modules",
  });
  cpSync(
    path.join(path.dirname(HQ), "..", "..", "coordinator", "src"),
    path.join(root, "packages", "coordinator", "src"),
    { recursive: true },
  );
  const engineDir = path.join(root, "packages", "orchestrator", "bin");
  mkdirSync(engineDir, { recursive: true });
  writeFileSync(
    path.join(engineDir, "orchestrator.js"),
    'import "yaml"; console.log(process.argv.slice(2).join(" "));',
  );
  writeFileSync(path.join(root, "pnpm-lock.yaml"), "");
  const tools = path.join(base, "fresh-bin");
  mkdirSync(tools);
  const pnpm = (script: string) => {
    writeFileSync(path.join(tools, "pnpm"), `#!/bin/sh\n${script}\n`);
    chmodSync(path.join(tools, "pnpm"), 0o755);
  };
  const setup = () => {
    const { HQ_ORCHESTRATOR: _engine, ...env } = process.env;
    return spawnSync(
      process.execPath,
      [path.join(root, "packages", "hq", "bin", "hq.mjs"), "setup", "repo"],
      {
        cwd: root,
        encoding: "utf8",
        env: { ...env, PATH: `${tools}:${env.PATH}` },
      },
    );
  };
  pnpm("echo no network >&2; exit 1");
  const refused = setup();
  assert.equal(refused.status, 1);
  assert.match(
    refused.stderr,
    /pnpm install failed: no network\nnext: .*pnpm install --frozen-lockfile/,
  );
  assert.doesNotMatch(refused.stderr, /MODULE_NOT_FOUND/);
  pnpm("mkdir -p node_modules/yaml && : > node_modules/yaml/index.js");
  const first = setup();
  assert.deepEqual([first.status, first.stdout], [0, "setup repo\n"]);
  assert.match(first.stderr, /installing the packages of the HQ/);
  assert.deepEqual([setup().status, setup().stderr], [0, ""]);
});
