import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { tempDir } from "@clankerlabs/common/testing";
import { readDevcontainer } from "../../src/devcontainer/read.ts";
import { renderEnvFile, resolveEnv } from "../../src/container/env.ts";
import {
  mintedReadLines,
  mintedValues,
  parseMinted,
} from "../../src/container/minted.ts";
import { planContainer } from "../../src/plan/plan.ts";
import { provisionPod } from "../../src/container/pod-provision.ts";
import { memberFile } from "../helpers/pod-read.ts";
import {
  containerFake,
  defaultPodEntries,
  findScript,
  heredocFile,
  loadInput,
  podInputFor,
} from "./helpers.ts";

/**
 * `env.minted`: a secret only the repository's own services share. The engine makes it once, keeps it
 * from the last provision (read back from the env file it wrote on the host), and no store holds it.
 */

const read = (orchestrator: Record<string, unknown>) =>
  readDevcontainer(memberFile(3000, "web", {}, orchestrator), {
    label: "t",
    hostRef: "./hosts/acme-hel1.yml",
    repo: { url: "https://github.com/acme/hello" },
  });

describe("the `env.minted` block", () => {
  it("is a list of env names, resolved to a manifest that carries it", () => {
    const r = read({ env: { minted: ["HMAC_KEY", "INTERNAL_TOKEN"] } });
    assert.equal(r.ok, true);
    if (!r.ok) return;
    assert.deepEqual(r.manifest.env.minted, ["HMAC_KEY", "INTERNAL_TOKEN"]);
  });

  it("is empty when the file names none", () => {
    const r = read({});
    assert.deepEqual(r.ok && r.manifest.env.minted, []);
  });

  it("refuses a name that is not an environment variable name", () => {
    assert.equal(read({ env: { minted: ["not a name"] } }).ok, false);
  });

  it("refuses a name another set already holds, in either direction", () => {
    for (const env of [
      { secrets: ["KEY"], minted: ["KEY"] },
      { optionalSecrets: ["KEY"], minted: ["KEY"] },
      { secrets: ["KEY"], optionalSecrets: ["KEY"] },
    ]) {
      const r = read({ env });
      assert.equal(r.ok, false);
      if (!r.ok) assert.match(r.errors.join("\n"), /already declared in/);
    }
    const r = read({ env: { minted: ["NODE_ENV"] } });
    assert.equal(r.ok, true);
    const clash = readDevcontainer(
      memberFile(
        3000,
        "web",
        { containerEnv: { KEY: "x" } },
        {
          env: { minted: ["KEY"] },
        },
      ),
      {
        label: "t",
        hostRef: "./hosts/acme-hel1.yml",
        repo: { url: "https://github.com/acme/hello" },
      },
    );
    assert.equal(clash.ok, false);
  });

  it("cannot be swapped by the egress proxy: a minted value has no host to be swapped for", () => {
    const r = read({
      env: { minted: ["HMAC_KEY"] },
      egress: {
        proxy: {
          enabled: true,
          secrets: [{ name: "HMAC_KEY", hosts: ["api.example.com"] }],
        },
      },
    });
    assert.equal(r.ok, false);
    if (!r.ok)
      assert.match(
        r.errors.join("\n"),
        /not in env\.secrets or env\.optionalSecrets/,
      );
  });
});

describe("the read-back of a kept value", () => {
  let dir: string;
  beforeEach(() => {
    dir = tempDir("minted-");
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const readBack = (envFile: string, names: string[], service = "web") =>
    parseMinted(
      execFileSync(
        "sh",
        [
          "-c",
          mintedReadLines([{ service, envFile, names }]).join("\n") + "\n",
        ],
        { encoding: "utf8" },
      ),
    );

  it("reads each name from the env file the engine wrote, with the quotes off, and nothing for a name or a file that is not there", () => {
    const file = path.join(dir, "env");
    fs.writeFileSync(
      file,
      "# --- minted ---\nHMAC_KEY='abc-DEF_123'\nOTHER='x'\nHMAC_KEY_2='no'\n",
    );
    assert.deepEqual(readBack(file, ["HMAC_KEY", "GONE"]), {
      web: { HMAC_KEY: "abc-DEF_123" },
    });
    assert.deepEqual(readBack(path.join(dir, "absent"), ["HMAC_KEY"]), {});
  });

  it("refuses a name the shell could read as more than a name", () => {
    assert.throws(
      () =>
        mintedReadLines([
          { service: "web", envFile: "/x", names: ["A'; rm -rf /; '"] },
        ]),
      { message: /not an environment variable name/ },
    );
  });

  it("keeps what the host holds and makes a value only for a name it does not", () => {
    let n = 0;
    const mint = () => `new-${++n}`;
    assert.deepEqual(mintedValues(["A", "B"], { A: "kept" }, mint), {
      A: "kept",
      B: "new-1",
    });
    assert.deepEqual(mintedValues(["A"], undefined, mint), { A: "new-2" });
    assert.deepEqual(mintedValues([], undefined, mint), {});
  });
});

describe("the env file", () => {
  it("writes each minted name after the secrets, as its own section, and refuses a name with no value", async () => {
    const input = await loadInput("engineer", "alice");
    const plan = planContainer(input.manifest, input.spec, "alice", input.zone);
    const manifest = {
      ...input.manifest,
      env: { ...input.manifest.env, minted: ["HMAC_KEY"] },
    };
    const entries = resolveEnv({
      manifest,
      plan,
      secrets: { APP_SECRET: "a", STRIPE_KEY: "s" },
      minted: { HMAC_KEY: "kept-value" },
      computed: [],
      resources: [],
    });
    const names = entries.map((e) => `${e.source}:${e.name}`);
    assert.ok(names.includes("minted:HMAC_KEY"));
    assert.equal(
      names.indexOf("minted:HMAC_KEY"),
      names.indexOf("secrets:STRIPE_KEY") + 1,
    );
    assert.ok(
      renderEnvFile(entries).includes(
        "# --- minted ---\nHMAC_KEY='kept-value'",
      ),
    );
    assert.throws(
      () =>
        resolveEnv({
          manifest,
          plan,
          secrets: { APP_SECRET: "a", STRIPE_KEY: "s" },
          minted: {},
          computed: [],
          resources: [],
        }),
      { message: /env\.minted names HMAC_KEY but no value was made for it/ },
    );
  });
});

describe("provisionPod with a minted secret", () => {
  const entries = () => {
    const [, other, notes] = defaultPodEntries();
    return [
      {
        slug: "acme/hello",
        text: memberFile(3000, "web", {}, { env: { minted: ["HMAC_KEY"] } }),
        ref: "develop",
        sha: "1".repeat(40),
      },
      other!,
      notes!,
    ];
  };
  const ENV = "/opt/factory/containers/dev-alice/hello/env";

  it("makes a value on the first provision, writes it to the member's env file, and asks the host for what it kept", async () => {
    const f = await containerFake({});
    await provisionPod(podInputFor(f, { entries: entries() }), f.deps);
    const state = f.sshScripts.find((s) =>
      s.script.includes("pod-record-begin"),
    )!;
    assert.ok(
      state.script.includes(`sed -n 's/^HMAC_KEY=//p' '${ENV}'`),
      state.script,
    );
    const file = heredocFile(findScript(f, "pod-selected="), `${ENV}.tmp`);
    const m = /^HMAC_KEY='([^']+)'$/m.exec(file);
    // The fake host's minter answers a fixed canary; the engine's own makes 24 random bytes.
    assert.equal(m?.[1], f.deps.mintToken());
    assert.ok(!f.logs.join("\n").includes(m![1]!));
  });

  it("keeps the value the host holds: the next provision writes the same one", async () => {
    const f = await containerFake({
      hostMinted: { hello: { HMAC_KEY: "kept-from-last-time" } },
    });
    await provisionPod(podInputFor(f, { entries: entries() }), f.deps);
    const file = heredocFile(findScript(f, "pod-selected="), `${ENV}.tmp`);
    assert.ok(file.includes("HMAC_KEY='kept-from-last-time'"), file);
  });

  it("asks the host for nothing when no member mints", async () => {
    const f = await containerFake({});
    await provisionPod(podInputFor(f), f.deps);
    const state = f.sshScripts.find((s) =>
      s.script.includes("pod-record-begin"),
    )!;
    assert.ok(!state.script.includes("minted="), state.script);
  });
});
