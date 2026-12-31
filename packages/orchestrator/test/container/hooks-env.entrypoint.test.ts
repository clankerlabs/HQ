import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ResolvedManifest } from "../../src/schema/resolved.ts";
import { containerConfig } from "../helpers/container-config.ts";

/**
 * `hooks.env` in `images/entrypoint.sh`, in the style
 * of `entrypoint.golden.test.ts`: the script is SOURCED
 * (`FACTORY_ENTRYPOINT_SOURCED=1`, functions only) and `as_user` is run
 * against a resolved fixture manifest with `sudo` replaced by a shim that
 * reproduces the ONE property of real sudo that matters here — it resets the
 * environment and passes through only what `--preserve-env=` names.
 *
 * The assertion is behavioural: a hook sees `FACTORY_BROKER_SECRET` iff the manifest
 * lists it, never `TAILSCALE_AUTH_KEY` (also reserved, not listed), and
 * always what the env file holds. `entrypoint.golden.test.ts` is
 * untouched; its `as_user` shim replaces the function wholesale, so this
 * file is where the real one is exercised.
 */
const ROOT = path.resolve(import.meta.dirname, "..", "..", "..", "..");
const ENTRYPOINT = path.join(ROOT, "images", "entrypoint.sh");

const haveJq = spawnSync("jq", ["--version"]).status === 0;
const bashIt = haveJq ? it : it.skip;

import { SUDO_SHIM } from "../helpers/sudo-shim.ts";
import { tempDir } from "@clankerlabs/common/testing";

async function resolved(
  hooksEnv: string[] | undefined,
): Promise<{ manifest: string; repo: string; envFile: string }> {
  const m = structuredClone(containerConfig()) as ResolvedManifest;
  m.access.tailscale!.hostname = "dev-alice";
  m.coordination!.actorLabel = "dev-alice";
  if (hooksEnv !== undefined) m.hooks.env = hooksEnv;
  const dir = tempDir("factory-hooks-env-");
  const manifest = path.join(dir, "manifest.json");
  fs.writeFileSync(manifest, JSON.stringify(m, null, 2));
  const repo = path.join(dir, "repo");
  fs.mkdirSync(repo);
  const envFile = path.join(repo, ".env.local");
  fs.writeFileSync(envFile, "FROM_FILE='yes'\n");
  return { manifest, repo, envFile };
}

/** `hook` is single-quoted into the sourced shell so its `$` expansions happen INSIDE as_user, as a real hook's would. */
function runHook(
  files: { manifest: string; repo: string; envFile: string },
  hook: string,
) {
  if (hook.includes("'"))
    throw new Error("test hooks cannot contain a single quote");
  const r = spawnSync(
    "bash",
    [
      "-c",
      `. '${ENTRYPOINT}'\n${SUDO_SHIM}\nfactory_read_config; CFG_REPO_DIR='${files.repo}'; CFG_ENV_PATH='${files.envFile}'; as_user '${hook}'`,
    ],
    {
      env: {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        HOME: os.homedir(),
        FACTORY_ENTRYPOINT_SOURCED: "1",
        FACTORY_MANIFEST: files.manifest,
        FACTORY_USER: "alice",
        FACTORY_BROKER_SECRET: "ghp-secret",
        TAILSCALE_AUTH_KEY: "tskey-secret",
        FACTORY_BROKER_ACCESS_ID: "access-id",
        FACTORY_BROKER_ACCESS_SECRET: "access-secret",
        REPO_URL: "https://github.com/acme/acme-app",
      },
      encoding: "utf8",
    },
  );
  return { code: r.status ?? -1, out: r.stdout, err: r.stderr };
}

const PROBE =
  'echo "FACTORY_BROKER_SECRET=${FACTORY_BROKER_SECRET:-unset} TAILSCALE_AUTH_KEY=${TAILSCALE_AUTH_KEY:-unset} FROM_FILE=${FROM_FILE:-unset} PWD=$PWD"';

describe("images/entrypoint.sh: hooks.env allow-list", () => {
  it("as_user derives --preserve-env from .hooks.env and nothing else", () => {
    const src = fs.readFileSync(ENTRYPOINT, "utf8");
    const fn = src.slice(
      src.indexOf("as_user() {"),
      src.indexOf("\n}", src.indexOf("as_user() {")),
    );
    assert.ok(fn.includes('names="$(factory_hook_env_names)"'), fn);
    assert.ok(fn.includes('keep=("--preserve-env=$names")'), fn);
    assert.match(fn, /sudo "\$\{keep\[@\]\}" -u "\$CFG_REPO_USER" -H bash -c/);
    assert.ok(
      src.includes(
        'jq -r \'.hooks.env // [] | join(",")\' "$FACTORY_MANIFEST"',
      ),
      src,
    );
    // The names are passed BY NAME; no value is ever spliced into the command line.
    assert.doesNotMatch(fn, /\$\{!/);
  });

  bashIt(
    "a hook sees FACTORY_BROKER_SECRET iff hooks.env lists it, never TAILSCALE_AUTH_KEY, and always the env file",
    async () => {
      const listed = runHook(await resolved(["FACTORY_BROKER_SECRET"]), PROBE);
      assert.equal(listed.err, "");
      assert.equal(listed.code, 0);
      assert.match(
        listed.out.trim(),
        /^FACTORY_BROKER_SECRET=ghp-secret TAILSCALE_AUTH_KEY=unset FROM_FILE=yes PWD=.*\/repo$/,
      );

      const empty = runHook(await resolved([]), PROBE);
      assert.equal(empty.code, 0);
      assert.match(
        empty.out.trim(),
        /^FACTORY_BROKER_SECRET=unset TAILSCALE_AUTH_KEY=unset FROM_FILE=yes/,
      );

      // The schema default (no `hooks.env` key at all in an older resolved manifest) is the empty list.
      const files = await resolved(undefined);
      const raw = JSON.parse(fs.readFileSync(files.manifest, "utf8"));
      delete raw.hooks.env;
      fs.writeFileSync(files.manifest, JSON.stringify(raw));
      const absent = runHook(files, PROBE);
      assert.equal(absent.code, 0);
      assert.match(
        absent.out.trim(),
        /^FACTORY_BROKER_SECRET=unset TAILSCALE_AUTH_KEY=unset FROM_FILE=yes/,
      );
    },
  );

  bashIt(
    "two listed names pass through together; a hook's exit status is as_user's",
    async () => {
      const both = runHook(
        await resolved(["FACTORY_BROKER_SECRET", "TAILSCALE_AUTH_KEY"]),
        PROBE,
      );
      assert.match(
        both.out.trim(),
        /^FACTORY_BROKER_SECRET=ghp-secret TAILSCALE_AUTH_KEY=tskey-secret FROM_FILE=yes/,
      );
      const failing = runHook(
        await resolved(["FACTORY_BROKER_SECRET"]),
        "exit 7",
      );
      assert.equal(failing.code, 7);
    },
  );

  bashIt(
    "the broker's Access service token reaches a hook only when hooks.env lists it",
    async () => {
      const probe =
        'echo "ID=${FACTORY_BROKER_ACCESS_ID:-unset} SECRET=${FACTORY_BROKER_ACCESS_SECRET:-unset}"';
      const none = runHook(await resolved([]), probe);
      assert.equal(none.out.trim(), "ID=unset SECRET=unset");
      const listed = runHook(
        await resolved([
          "FACTORY_BROKER_ACCESS_ID",
          "FACTORY_BROKER_ACCESS_SECRET",
        ]),
        probe,
      );
      assert.equal(listed.out.trim(), "ID=access-id SECRET=access-secret");
    },
  );
});
