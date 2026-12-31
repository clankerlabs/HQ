import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { tempDir } from "@clankerlabs/common/testing";
import type { ResolvedManifest } from "../../src/schema/resolved.ts";
import {
  hookReportScript,
  hookWarnings,
  parseHookReport,
} from "../../src/container/hook-report.ts";
import { SUDO_SHIM } from "../helpers/sudo-shim.ts";
import { containerConfig } from "../helpers/container-config.ts";

/**
 * The lifecycle-hook report: a NON-fatal hook that fails must not be only a
 * `WARNING:` line in `docker logs`, where nothing outside the container
 * would say, for example, that a seed failed at every boot. The
 * entrypoint's `run_hooks` writes `/run/factory/hooks.tsv` (one line per
 * hook) and keeps a failed hook's output tail, and `verify` reads it back
 * after the bootstrap marker: each failure is a warning on the run's card.
 *
 * Two halves, both EXECUTED: `run_hooks` sourced from the real entrypoint
 * (the sudo shim, a manifest with one passing, one failing non-fatal and
 * one fatal hook), and the rendered host-side reader script against a
 * `docker` stub that `cat`s the files the first half wrote.
 */
const ROOT = path.resolve(import.meta.dirname, "..", "..", "..", "..");
const ENTRYPOINT = path.join(ROOT, "images", "entrypoint.sh");
const haveJq = spawnSync("jq", ["--version"]).status === 0;
const bashIt = haveJq ? it : it.skip;

async function fixture(hooks: {
  provision: (string | { name: string; run: string; fatal?: boolean })[];
}): Promise<{ manifest: string; repo: string; envFile: string; run: string }> {
  const m = structuredClone(containerConfig()) as ResolvedManifest;
  // The two templated values the engine renders per user (the sourced
  // entrypoint refuses an unrendered `{user}`).
  m.access.tailscale!.hostname = "dev-alice";
  m.coordination!.actorLabel = "dev-alice";
  m.hooks.provision = hooks.provision as ResolvedManifest["hooks"]["provision"];
  const dir = tempDir("factory-hook-report-");
  const manifest = path.join(dir, "manifest.json");
  fs.writeFileSync(manifest, JSON.stringify(m, null, 2));
  const repo = path.join(dir, "repo");
  fs.mkdirSync(repo);
  const envFile = path.join(repo, ".env.local");
  fs.writeFileSync(envFile, "FROM_FILE='yes'\n");
  return { manifest, repo, envFile, run: path.join(dir, "run") };
}

/** Source the entrypoint and run `.hooks.provision` with /run/factory redirected into the fixture. */
function runHooks(f: {
  manifest: string;
  repo: string;
  envFile: string;
  run: string;
}) {
  const r = spawnSync(
    "bash",
    [
      "-c",
      `. '${ENTRYPOINT}'\n${SUDO_SHIM}\nchown() { :; }\nfactory_read_config; CFG_REPO_DIR='${f.repo}'; CFG_ENV_PATH='${f.envFile}'\nFACTORY_HOOKS_REPORT='${f.run}/hooks.tsv'; FACTORY_HOOKS_DIR='${f.run}/hooks'; FACTORY_HOOK_LOG_LINES=3\nrun_hooks '.hooks.provision'`,
    ],
    {
      env: {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        HOME: os.homedir(),
        FACTORY_ENTRYPOINT_SOURCED: "1",
        FACTORY_MANIFEST: f.manifest,
        FACTORY_USER: "alice",
        REPO_URL: "https://github.com/acme/acme-app",
      },
      encoding: "utf8",
    },
  );
  return { code: r.status ?? -1, out: r.stdout, err: r.stderr };
}

describe("images/entrypoint.sh run_hooks: the hook report", () => {
  bashIt(
    "records every hook (ok / failed + exit), keeps only a FAILED hook's output tail, and a fatal one still ends the boot",
    async () => {
      const f = await fixture({
        provision: [
          { name: "fine", run: "echo hello-from-fine" },
          {
            name: "seed marketplace registry",
            run: "echo line1; echo line2; echo line3; echo 'Fatal: 404' >&2; exit 7",
            fatal: false,
          },
          "true",
        ],
      });
      const r = runHooks(f);
      assert.equal(r.code, 0);
      assert.ok(
        r.err.includes(
          "hook 'seed marketplace registry' failed (non-fatal, exit 7",
        ),
        r.err,
      );
      assert.equal(
        fs.readFileSync(path.join(f.run, "hooks.tsv"), "utf8"),
        [
          "provision\tfine\tok\t0",
          "provision\tseed marketplace registry\tfailed\t7",
          "provision\ttrue\tok\t0",
          "",
        ].join("\n"),
      );
      const logs = fs.readdirSync(path.join(f.run, "hooks")).sort();
      // Only the failed hook's log survives, trimmed to the last N lines.
      assert.deepEqual(logs, ["provision-1.log"]);
      assert.equal(
        fs.readFileSync(path.join(f.run, "hooks", "provision-1.log"), "utf8"),
        "line2\nline3\nFatal: 404\n",
      );
      // The hook's output still reached the container log.
      assert.ok(r.out.includes("hello-from-fine"), r.out);
      assert.ok(r.out.includes("line1"), r.out);

      const fatal = await fixture({
        provision: [
          { name: "ok", run: "true" },
          { name: "must", run: "exit 2" },
          { name: "never", run: "echo never-ran" },
        ],
      });
      const fr = runHooks(fatal);
      assert.notEqual(fr.code, 0);
      assert.ok(
        fr.err.includes("hook 'must' failed (.hooks.provision, exit 2)"),
        fr.err,
      );
      assert.ok(!fr.out.includes("never-ran"), fr.out);
      assert.equal(
        fs.readFileSync(path.join(fatal.run, "hooks.tsv"), "utf8"),
        "provision\tok\tok\t0\nprovision\tmust\tfailed\t2\n",
      );
    },
  );
});

describe("verify: the report read back and turned into warnings", () => {
  bashIt(
    "the rendered reader script, against a docker stub serving the files, yields one warning per failed hook with the tail indented",
    () => {
      const dir = tempDir("hook-reader-");
      const run = path.join(dir, "run");
      fs.mkdirSync(path.join(run, "hooks"), { recursive: true });
      fs.writeFileSync(
        path.join(run, "hooks.tsv"),
        [
          "postClone\tlink\tok\t0",
          "provision\tmigrate\tok\t0",
          "provision\tseed marketplace registry\tfailed\t1",
          "provision\tpublish base layer\tfailed\t1",
          "provision\tprod-boot check\tok\t0",
          "",
        ].join("\n"),
      );
      fs.writeFileSync(
        path.join(run, "hooks", "provision-1.log"),
        "[Seed] Starting marketplace → R2 seed\n[Seed] Fatal: TypeError: fetch failed\n",
      );
      // provision-2 has no log (an older image, say): the warning has no tail.
      const bin = path.join(dir, "bin");
      fs.mkdirSync(bin);
      fs.writeFileSync(
        path.join(bin, "docker"),
        `#!/bin/sh
# docker exec <container> <cmd...> — serve the fixture's /run/factory.
[ "$1" = exec ] || exit 1
shift; C="$1"; shift
[ "$C" = dev-alice-web-1 ] || [ "$C" = dev-alice-api-1 ] || exit 1
case "$1" in
  cat) f="$2";;
  test) f="$3";;
  *) exit 1;;
esac
f="${run}\${f#/run/factory}"
[ "$C" = dev-alice-api-1 ] && exit 1   # api wrote no report this boot
[ "$1" = test ] && { [ -f "$f" ]; exit; }
cat "$f"
`,
        { mode: 0o755 },
      );
      const r = spawnSync(
        "bash",
        ["-c", hookReportScript(["dev-alice-web-1", "dev-alice-api-1"])],
        { env: { PATH: `${bin}:${process.env.PATH}` }, encoding: "utf8" },
      );
      assert.equal(r.status, 0);
      const results = parseHookReport(r.stdout);
      assert.deepEqual(
        results.map((x) => [x.container, x.list, x.name, x.ok, x.exit]),
        [
          ["dev-alice-web-1", "postClone", "link", true, 0],
          ["dev-alice-web-1", "provision", "migrate", true, 0],
          [
            "dev-alice-web-1",
            "provision",
            "seed marketplace registry",
            false,
            1,
          ],
          ["dev-alice-web-1", "provision", "publish base layer", false, 1],
          ["dev-alice-web-1", "provision", "prod-boot check", true, 0],
        ],
      );
      assert.equal(
        results[2]!.tail,
        "[Seed] Starting marketplace → R2 seed\n[Seed] Fatal: TypeError: fetch failed",
      );
      assert.equal(results[3]!.tail, undefined);
      assert.deepEqual(hookWarnings(results), [
        "dev-alice-web-1: hook 'seed marketplace registry' (hooks.provision) failed non-fatally (exit 1) — the container is up without it\n    [Seed] Starting marketplace → R2 seed\n    [Seed] Fatal: TypeError: fetch failed",
        "dev-alice-web-1: hook 'publish base layer' (hooks.provision) failed non-fatally (exit 1) — the container is up without it",
      ]);
      // A container with no report (nothing ran, or an older image) is no warning.
      assert.deepEqual(
        parseHookReport("factory-hooks x begin\nfactory-hooks x end\n"),
        [],
      );
    },
  );

  it("refuses a container name it would word-split", () => {
    assert.throws(() => hookReportScript(["dev alice"]), {
      message: /not a container name/,
    });
  });
});
