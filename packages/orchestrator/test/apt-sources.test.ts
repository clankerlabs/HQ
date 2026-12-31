import assert from "node:assert/strict";
import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { tempDir } from "@clankerlabs/common/testing";
import {
  APT_PINNED_KEY_FUNCTION,
  CHECK_TAILSCALE_VERSION,
  UPDATE_TAILSCALE_TO_MINIMUM,
  DOCKER_APT_KEY_FINGERPRINT,
  INSTALL_DOCKER,
  INSTALL_TAILSCALE,
  TAILSCALE_APT_KEY_FINGERPRINT,
  TAILSCALE_VERSION_FUNCTIONS,
} from "../src/host/apt-sources.ts";
import { renderCloudInit } from "../src/host/cloud-init.ts";
import { ignoredInputs } from "../src/providers/ignored-inputs.ts";
import { EXISTING_HOST_BOOTSTRAP } from "../src/providers/machine/existing.ts";
import { freshSpec, REPO_ROOT } from "./helpers/specs.ts";
import { renderConverge } from "../src/host/converge.ts";
import { readHostFiles } from "../src/host/files.ts";
import {
  TAILSCALE_MIN_VERSION,
  tailscaleVersionAtLeast,
} from "../src/host/tailscale-pin.ts";

/**
 * Docker and the tailnet daemon come from their apt repositories, and the
 * signing key of each is checked against a pinned fingerprint before apt
 * trusts it. Neither path pipes a downloaded script into a root shell.
 */
describe("the host's apt repositories", () => {
  const hosts: Record<string, string> = {
    "cloud-init": renderCloudInit(freshSpec()),
    "existing server bootstrap": EXISTING_HOST_BOOTSTRAP,
  };

  for (const [name, text] of Object.entries(hosts))
    it(`${name} installs both from a checked key, not from a piped script`, () => {
      assert.doesNotMatch(text, /get\.docker\.com/);
      assert.doesNotMatch(text, /\|\s*(ba)?sh\b/);
      assert.ok(!text.includes("noble.tailscale-keyring.list"), text);
      assert.ok(text.includes(INSTALL_DOCKER.split("\n")[0]!.trim()), text);
      assert.ok(text.includes(INSTALL_TAILSCALE.split("\n")[0]!.trim()), text);
      assert.ok(text.includes(DOCKER_APT_KEY_FINGERPRINT), text);
      assert.ok(text.includes(TAILSCALE_APT_KEY_FINGERPRINT), text);
      assert.match(text, /signed-by=\/etc\/apt\/keyrings\/docker\.gpg/);
      assert.match(
        text,
        /signed-by=\/usr\/share\/keyrings\/tailscale-archive-keyring\.gpg/,
      );
    });

  it("the pinned fingerprints are 40 hex digits (a full primary-key fingerprint, not a short id)", () => {
    assert.match(DOCKER_APT_KEY_FINGERPRINT, /^[0-9A-F]{40}$/);
    assert.match(TAILSCALE_APT_KEY_FINGERPRINT, /^[0-9A-F]{40}$/);
  });

  it("the existing server bootstrap installs nothing when Docker is there and Tailscale is there at the minimum version; an older Tailscale is updated from the stable repository", () => {
    assert.ok(
      EXISTING_HOST_BOOTSTRAP.includes(
        "if ! command -v docker >/dev/null 2>&1; then",
      ),
      EXISTING_HOST_BOOTSTRAP,
    );
    assert.ok(
      EXISTING_HOST_BOOTSTRAP.includes(
        'if ! command -v tailscale >/dev/null 2>&1 || ! version_at_least "$(tailscale_version)" 1.106; then',
      ),
      EXISTING_HOST_BOOTSTRAP,
    );
    assert.ok(
      EXISTING_HOST_BOOTSTRAP.includes(TAILSCALE_VERSION_FUNCTIONS),
      EXISTING_HOST_BOOTSTRAP,
    );
    assert.ok(
      EXISTING_HOST_BOOTSTRAP.includes(
        "https://pkgs.tailscale.com/stable/ubuntu noble main",
      ),
      EXISTING_HOST_BOOTSTRAP,
    );
  });
});

describe("a server whose owner already installed Docker", () => {
  /** Runs the bootstrap with only the given tools on the PATH; `apt-get` notes what it is asked for. */
  const bootstrap = (compose: boolean) => {
    const dir = tempDir("own-docker-");
    const tool = (name: string, body: string) =>
      fs.writeFileSync(path.join(dir, name), `#!${BASH}\n${body}\n`, {
        mode: 0o755,
      });
    tool("docker", compose ? "exit 0" : '[ "$1" != compose ]');
    tool("curl", "exit 0");
    tool("tailscale", `echo ${TAILSCALE_MIN_VERSION}.0`);
    tool("apt-get", 'echo "apt-get $*"');
    for (const t of ["sort", "head"])
      fs.symlinkSync(
        spawnSync("sh", ["-c", `command -v ${t}`], {
          encoding: "utf8",
        }).stdout.trim(),
        path.join(dir, t),
      );
    const r = spawnSync(
      BASH,
      ["-c", `set -euo pipefail\n${EXISTING_HOST_BOOTSTRAP}`],
      { env: { PATH: dir }, encoding: "utf8" },
    );
    fs.rmSync(dir, { recursive: true, force: true });
    return r;
  };

  it("gets jq, which the converge reads the daemon's settings with, and no other Docker", () => {
    const r = bootstrap(true);
    assert.equal(r.stderr, "");
    assert.equal(r.status, 0);
    assert.match(r.stdout, /apt-get install .*\bjq\b/);
    assert.ok(!r.stdout.includes("docker-ce"), r.stdout);
  });

  it("is told which package brings the compose plugin when it has none", () => {
    const r = bootstrap(false);
    assert.equal(r.status, 1);
    assert.ok(r.stderr.includes("docker-compose-plugin"), r.stderr);
    assert.ok(r.stderr.includes("docker-compose-v2"), r.stderr);
  });
});

describe("a changed first-boot script never replaces a running server", () => {
  it("userData is an ignored input of every server type that takes it", () => {
    // host-entry.ts adds these to `ignoreChanges` of each resource of the host
    // program, so the diff reads the stored value: no update, no replacement.
    assert.ok(ignoredInputs("hcloud:index/server:Server").includes("userData"));
    assert.ok(ignoredInputs("aws:ec2/instance:Instance").includes("userData"));
  });
});

/** bash by its full path: the faked-client tests run with a PATH that holds nothing else. */
const BASH = spawnSync("sh", ["-c", "command -v bash"], {
  encoding: "utf8",
}).stdout.trim();

const hasGpg = spawnSync("gpg", ["--version"]).status === 0;

(hasGpg ? describe : describe.skip)("apt_pinned_key", () => {
  let dir: string;
  const run = (url: string, want: string, keyring: string) =>
    spawnSync(
      "bash",
      [
        "-c",
        `set -euo pipefail\n${APT_PINNED_KEY_FUNCTION}\napt_pinned_key "$1" "$2" "$3"`,
        "bash",
        url,
        want,
        keyring,
      ],
      { encoding: "utf8" },
    );
  const keyFile = (name: string, uid: string) => {
    const home = fs.mkdtempSync(path.join(dir, "gnupg-"));
    fs.chmodSync(home, 0o700);
    const env = { ...process.env, GNUPGHOME: home };
    const gen = spawnSync(
      "gpg",
      [
        "--batch",
        "--passphrase",
        "",
        "--quick-gen-key",
        uid,
        "ed25519",
        "sign",
        "never",
      ],
      { env, encoding: "utf8" },
    );
    assert.equal(gen.status, 0);
    const listing = spawnSync(
      "gpg",
      ["--batch", "--with-colons", "--list-keys"],
      {
        env,
        encoding: "utf8",
      },
    ).stdout;
    const fingerprint = listing
      .split("\n")
      .find((l) => l.startsWith("fpr:"))!
      .split(":")[9]!;
    const file = path.join(dir, name);
    const exported = spawnSync("gpg", ["--batch", "--export", fingerprint], {
      env,
    }).stdout;
    fs.writeFileSync(file, exported);
    spawnSync("gpgconf", ["--kill", "gpg-agent"], { env });
    return { file, fingerprint };
  };

  before(() => {
    dir = tempDir("apt-key-");
  });
  after(() => fs.rmSync(dir, { recursive: true, force: true }));

  it("writes the key to the keyring when its fingerprint is the pinned one", () => {
    const k = keyFile("good.gpg", "pinned <a@example.test>");
    const keyring = path.join(dir, "ring", "good.gpg");
    const r = run(`file://${k.file}`, k.fingerprint, keyring);
    assert.equal(r.status, 0);
    assert.ok(fs.statSync(keyring).size > 0);
    assert.equal(fs.statSync(keyring).mode & 0o777, 0o644);
  });

  it("stops, and writes nothing, when the key is another one", () => {
    const k = keyFile("other.gpg", "other <b@example.test>");
    const keyring = path.join(dir, "ring", "other.gpg");
    const r = run(`file://${k.file}`, "A".repeat(40), keyring);
    assert.notEqual(r.status, 0);
    assert.ok(r.stderr.includes("is not the pinned one"), r.stderr);
    assert.equal(fs.existsSync(keyring), false);
  });

  it("keeps only the pinned key when the download carries a second one", () => {
    const a = keyFile("a.gpg", "a <a@example.test>");
    const b = keyFile("b.gpg", "b <b@example.test>");
    const both = path.join(dir, "both.gpg");
    fs.writeFileSync(
      both,
      Buffer.concat([fs.readFileSync(a.file), fs.readFileSync(b.file)]),
    );
    const keyring = path.join(dir, "ring", "both.gpg");
    assert.equal(run(`file://${both}`, a.fingerprint, keyring).status, 0);
    const shown = spawnSync("gpg", ["--show-keys", "--with-colons", keyring], {
      encoding: "utf8",
    }).stdout;
    const primaries = shown
      .split("\n")
      .filter((l) => l.startsWith("fpr:"))
      .map((l) => l.split(":")[9]);
    assert.deepEqual(primaries, [a.fingerprint]);
  });
});

describe("the host's Tailscale is the stable repository's and at least the minimum version", () => {
  it("installs from the stable repository only, and checks the version right after the install", () => {
    assert.ok(
      INSTALL_TAILSCALE.includes(
        "https://pkgs.tailscale.com/stable/ubuntu noble main",
      ),
      INSTALL_TAILSCALE,
    );
    assert.doesNotMatch(INSTALL_TAILSCALE, /unstable|\/track|nightly/);
    assert.equal(INSTALL_TAILSCALE.endsWith(CHECK_TAILSCALE_VERSION), true);
    assert.ok(
      CHECK_TAILSCALE_VERSION.includes(TAILSCALE_MIN_VERSION),
      CHECK_TAILSCALE_VERSION,
    );
  });

  it("the first-boot script and the converge of a tailnet host both carry the check; a host without a tailnet has none", () => {
    assert.ok(renderCloudInit(freshSpec()).includes(CHECK_TAILSCALE_VERSION));
    // (the bootstrap indents the install, check included)
    assert.ok(
      EXISTING_HOST_BOOTSTRAP.includes(
        CHECK_TAILSCALE_VERSION.replace(/^/gm, "  "),
      ),
      EXISTING_HOST_BOOTSTRAP,
    );
    const files = readHostFiles(REPO_ROOT);
    const tailnet = renderConverge({
      spec: freshSpec(),
      ...files,
      tunnelToken: "t",
      tailscaleAuthKey: "k",
    });
    assert.ok(tailnet.includes(UPDATE_TAILSCALE_TO_MINIMUM), tailnet);
    assert.ok(
      tailnet.indexOf(UPDATE_TAILSCALE_TO_MINIMUM) <
        tailnet.indexOf(CHECK_TAILSCALE_VERSION),
    );
    assert.ok(tailnet.includes(CHECK_TAILSCALE_VERSION), tailnet);
    // The version is read before the node is looked at or joined.
    assert.ok(
      tailnet.indexOf(CHECK_TAILSCALE_VERSION) <
        tailnet.indexOf("tailscale status --json"),
    );
    const direct = renderConverge({
      spec: freshSpec({
        access: { provider: "none" },
        machine: { provider: "hetzner", firewall: { ssh: true } },
        runtime: "compose",
        transport: { provider: "ssh" },
      } as never),
      ...files,
      tunnelToken: "t",
    });
    assert.ok(!direct.includes("tailscale_version"), direct);
  });
});

describe("the version check, run in bash against a faked `tailscale`", () => {
  let dir: string;
  let bin: string;
  before(() => {
    dir = tempDir("ts-version-");
    bin = path.join(dir, "bin");
    fs.mkdirSync(bin);
    // Only the tools the check uses, so a Tailscale installed on this machine is never found.
    for (const tool of ["head", "sort", "cp"]) {
      const found = spawnSync("sh", ["-c", `command -v ${tool}`], {
        encoding: "utf8",
      }).stdout.trim();
      fs.symlinkSync(found, path.join(bin, tool));
    }
  });
  after(() => fs.rmSync(dir, { recursive: true, force: true }));

  /** `tailscale version` as a client prints it: the version, then detail lines. */
  const fake = (version: string | undefined) => {
    const file = path.join(bin, "tailscale");
    fs.rmSync(file, { force: true });
    if (version !== undefined)
      fs.writeFileSync(
        file,
        `#!/bin/sh\nprintf '%s\\n  tailscale commit: abc\\n' '${version}'\n`,
        { mode: 0o755 },
      );
  };
  const check = () =>
    spawnSync(BASH, ["-c", `set -euo pipefail\n${CHECK_TAILSCALE_VERSION}`], {
      encoding: "utf8",
      env: { PATH: bin },
    });

  for (const v of [
    "1.106.4",
    "1.106.0",
    "1.106",
    "1.107.2",
    "1.200.0",
    "2.0.0",
  ])
    it(`passes with ${v}`, () => {
      fake(v);
      const r = check();
      assert.equal(r.status, 0);
      assert.ok(r.stdout.includes(`tailscale: ${v} (minimum 1.106)`), r.stdout);
    });

  for (const v of ["1.105.9", "1.99.0", "1.6.0"])
    it(`stops with ${v} and says how to update`, () => {
      fake(v);
      const r = check();
      assert.equal(r.status, 1);
      assert.ok(
        r.stderr.includes(`the host's Tailscale (${v}) is older than 1.106`),
        r.stderr,
      );
      assert.ok(
        r.stderr.includes("apt-get install --only-upgrade tailscale"),
        r.stderr,
      );
    });

  it("stops when Tailscale is not installed", () => {
    fake(undefined);
    const r = check();
    assert.equal(r.status, 1);
    assert.ok(
      r.stderr.includes("(not installed) is older than 1.106"),
      r.stderr,
    );
  });

  describe("the update before the check", () => {
    /** A `systemd-run` that records its command line and, when asked, makes the faked client current. */
    const fakeSystemdRun = (becomes: string | undefined) => {
      const file = path.join(bin, "systemd-run");
      fs.rmSync(file, { force: true });
      const upgraded = path.join(dir, "tailscale.upgraded");
      if (becomes !== undefined)
        fs.writeFileSync(
          upgraded,
          `#!/bin/sh\nprintf '%s\\n  tailscale commit: abc\\n' '${becomes}'\n`,
          { mode: 0o755 },
        );
      fs.writeFileSync(
        file,
        `#!/bin/sh\nprintf '%s\\n' "$*" >> '${dir}/systemd-run.log'\n${
          becomes === undefined ? "" : `cp '${upgraded}' '${bin}/tailscale'\n`
        }`,
        { mode: 0o755 },
      );
    };
    const run = () =>
      spawnSync(
        BASH,
        [
          "-c",
          `set -euo pipefail\n${UPDATE_TAILSCALE_TO_MINIMUM}\n${CHECK_TAILSCALE_VERSION}`,
        ],
        { encoding: "utf8", env: { PATH: bin } },
      );
    const calls = () =>
      fs.existsSync(path.join(dir, "systemd-run.log"))
        ? fs.readFileSync(path.join(dir, "systemd-run.log"), "utf8")
        : "";
    beforeEach(() => {
      fs.rmSync(path.join(dir, "systemd-run.log"), { force: true });
    });
    afterEach(() => {
      fs.rmSync(path.join(bin, "systemd-run"), { force: true });
    });

    it("updates a client below the minimum in a unit of its own, then passes", () => {
      fake("1.104.7");
      fakeSystemdRun("1.106.4");
      const r = run();
      assert.equal(r.status, 0);
      assert.ok(
        r.stdout.includes("tailscale: 1.104.7 is older than 1.106"),
        r.stdout,
      );
      assert.ok(
        r.stdout.includes("tailscale: 1.106.4 (minimum 1.106)"),
        r.stdout,
      );
      assert.ok(calls().includes("--wait"));
      assert.ok(calls().includes("--unit=factory-tailscale-update"));
      assert.ok(
        calls().includes("apt-get install -y -qq --only-upgrade tailscale"),
      );
    });

    it("stops when the repository has nothing newer", () => {
      fake("1.104.7");
      fakeSystemdRun(undefined);
      const r = run();
      assert.equal(r.status, 1);
      assert.ok(r.stderr.includes("is older than 1.106"), r.stderr);
    });

    it("touches nothing on a client that is current or missing", () => {
      fakeSystemdRun("9.9.9");
      fake("1.106.4");
      assert.equal(run().status, 0);
      fake(undefined);
      assert.equal(run().status, 1);
      assert.equal(calls(), "");
    });
  });

  it("the shell comparison and the TypeScript one agree", () => {
    fake("1.106.4");
    for (const [have, min] of [
      ["1.106.4", "1.106"],
      ["1.105.9", "1.106"],
      ["1.106", "1.106.4"],
      ["1.9.0", "1.106"],
      ["1.1000.0", "1.999"],
    ] as const) {
      const r = spawnSync(
        BASH,
        [
          "-c",
          `${TAILSCALE_VERSION_FUNCTIONS}\nif version_at_least "$1" "$2"; then echo yes; else echo no; fi`,
          "bash",
          have,
          min,
        ],
        { encoding: "utf8", env: { PATH: bin } },
      );
      assert.equal(
        r.stdout.trim(),
        tailscaleVersionAtLeast(have, min) ? "yes" : "no",
      );
    }
  });
});
