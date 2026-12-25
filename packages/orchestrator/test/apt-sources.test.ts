import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  APT_PINNED_KEY_FUNCTION,
  CHECK_TAILSCALE_VERSION,
  UPDATE_TAILSCALE_TO_MINIMUM,
  DOCKER_APT_KEY_FINGERPRINT,
  INSTALL_DOCKER,
  INSTALL_TAILSCALE,
  TAILSCALE_APT_KEY_FINGERPRINT,
  TAILSCALE_VERSION_FUNCTIONS,
} from "../src/host/apt-sources.js";
import { renderCloudInit } from "../src/host/cloud-init.js";
import { ignoredInputs } from "../src/providers/ignored-inputs.js";
import { EXISTING_HOST_BOOTSTRAP } from "../src/providers/machine/existing.js";
import { freshSpec, REPO_ROOT } from "./helpers/specs.js";
import { renderConverge } from "../src/host/converge.js";
import { readHostFiles } from "../src/host/files.js";
import {
  TAILSCALE_MIN_VERSION,
  tailscaleVersionAtLeast,
} from "../src/tailscale-pin.js";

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

  it.each(Object.entries(hosts))(
    "%s installs both from a checked key, not from a piped script",
    (_name, text) => {
      expect(text).not.toMatch(/get\.docker\.com/);
      expect(text).not.toMatch(/\|\s*(ba)?sh\b/);
      expect(text).not.toContain("noble.tailscale-keyring.list");
      expect(text).toContain(INSTALL_DOCKER.split("\n")[0]!.trim());
      expect(text).toContain(INSTALL_TAILSCALE.split("\n")[0]!.trim());
      expect(text).toContain(DOCKER_APT_KEY_FINGERPRINT);
      expect(text).toContain(TAILSCALE_APT_KEY_FINGERPRINT);
      expect(text).toMatch(/signed-by=\/etc\/apt\/keyrings\/docker\.gpg/);
      expect(text).toMatch(
        /signed-by=\/usr\/share\/keyrings\/tailscale-archive-keyring\.gpg/,
      );
    },
  );

  it("the pinned fingerprints are 40 hex digits (a full primary-key fingerprint, not a short id)", () => {
    expect(DOCKER_APT_KEY_FINGERPRINT).toMatch(/^[0-9A-F]{40}$/);
    expect(TAILSCALE_APT_KEY_FINGERPRINT).toMatch(/^[0-9A-F]{40}$/);
  });

  it("the existing server bootstrap installs nothing when Docker is there and Tailscale is there at the minimum version; an older Tailscale is updated from the stable repository", () => {
    expect(EXISTING_HOST_BOOTSTRAP).toContain(
      "if ! command -v docker >/dev/null 2>&1; then",
    );
    expect(EXISTING_HOST_BOOTSTRAP).toContain(
      'if ! command -v tailscale >/dev/null 2>&1 || ! version_at_least "$(tailscale_version)" 1.106; then',
    );
    expect(EXISTING_HOST_BOOTSTRAP).toContain(TAILSCALE_VERSION_FUNCTIONS);
    expect(EXISTING_HOST_BOOTSTRAP).toContain(
      "https://pkgs.tailscale.com/stable/ubuntu noble main",
    );
  });
});

describe("a server whose owner already installed Docker", () => {
  /** Runs the bootstrap with only the given tools on the PATH; `apt-get` notes what it is asked for. */
  const bootstrap = (compose: boolean) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "own-docker-"));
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
    expect(r.stderr).toBe("");
    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(/apt-get install .*\bjq\b/);
    expect(r.stdout).not.toContain("docker-ce");
  });

  it("is told which package brings the compose plugin when it has none", () => {
    const r = bootstrap(false);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("docker-compose-plugin");
    expect(r.stderr).toContain("docker-compose-v2");
  });
});

describe("a changed first-boot script never replaces a running server", () => {
  it("userData is an ignored input of every server type that takes it", () => {
    // host-entry.ts adds these to `ignoreChanges` of each resource of the host
    // program, so the diff reads the stored value: no update, no replacement.
    expect(ignoredInputs("hcloud:index/server:Server")).toContain("userData");
    expect(ignoredInputs("aws:ec2/instance:Instance")).toContain("userData");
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
    expect(gen.status).toBe(0);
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

  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "apt-key-"));
  });
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

  it("writes the key to the keyring when its fingerprint is the pinned one", () => {
    const k = keyFile("good.gpg", "pinned <a@example.test>");
    const keyring = path.join(dir, "ring", "good.gpg");
    const r = run(`file://${k.file}`, k.fingerprint, keyring);
    expect(r.status).toBe(0);
    expect(fs.statSync(keyring).size).toBeGreaterThan(0);
    expect(fs.statSync(keyring).mode & 0o777).toBe(0o644);
  });

  it("stops, and writes nothing, when the key is another one", () => {
    const k = keyFile("other.gpg", "other <b@example.test>");
    const keyring = path.join(dir, "ring", "other.gpg");
    const r = run(`file://${k.file}`, "A".repeat(40), keyring);
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("is not the pinned one");
    expect(fs.existsSync(keyring)).toBe(false);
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
    expect(run(`file://${both}`, a.fingerprint, keyring).status).toBe(0);
    const shown = spawnSync("gpg", ["--show-keys", "--with-colons", keyring], {
      encoding: "utf8",
    }).stdout;
    const primaries = shown
      .split("\n")
      .filter((l) => l.startsWith("fpr:"))
      .map((l) => l.split(":")[9]);
    expect(primaries).toEqual([a.fingerprint]);
  });
});

describe("the host's Tailscale is the stable repository's and at least the minimum version", () => {
  it("installs from the stable repository only, and checks the version right after the install", () => {
    expect(INSTALL_TAILSCALE).toContain(
      "https://pkgs.tailscale.com/stable/ubuntu noble main",
    );
    expect(INSTALL_TAILSCALE).not.toMatch(/unstable|\/track|nightly/);
    expect(INSTALL_TAILSCALE.endsWith(CHECK_TAILSCALE_VERSION)).toBe(true);
    expect(CHECK_TAILSCALE_VERSION).toContain(TAILSCALE_MIN_VERSION);
  });

  it("the first-boot script and the converge of a tailnet host both carry the check; a host without a tailnet has none", () => {
    expect(renderCloudInit(freshSpec())).toContain(CHECK_TAILSCALE_VERSION);
    // (the bootstrap indents the install, check included)
    expect(EXISTING_HOST_BOOTSTRAP).toContain(
      CHECK_TAILSCALE_VERSION.replace(/^/gm, "  "),
    );
    const files = readHostFiles(REPO_ROOT);
    const tailnet = renderConverge({
      spec: freshSpec(),
      ...files,
      tunnelToken: "t",
      tailscaleAuthKey: "k",
    });
    expect(tailnet).toContain(UPDATE_TAILSCALE_TO_MINIMUM);
    expect(tailnet.indexOf(UPDATE_TAILSCALE_TO_MINIMUM)).toBeLessThan(
      tailnet.indexOf(CHECK_TAILSCALE_VERSION),
    );
    expect(tailnet).toContain(CHECK_TAILSCALE_VERSION);
    // The version is read before the node is looked at or joined.
    expect(tailnet.indexOf(CHECK_TAILSCALE_VERSION)).toBeLessThan(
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
    expect(direct).not.toContain("tailscale_version");
  });
});

describe("the version check, run in bash against a faked `tailscale`", () => {
  let dir: string;
  let bin: string;
  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "ts-version-"));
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
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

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

  it.each(["1.106.4", "1.106.0", "1.106", "1.107.2", "1.200.0", "2.0.0"])(
    "passes with %s",
    (v) => {
      fake(v);
      const r = check();
      expect(r.status).toBe(0);
      expect(r.stdout).toContain(`tailscale: ${v} (minimum 1.106)`);
    },
  );

  it.each(["1.105.9", "1.99.0", "1.6.0"])(
    "stops with %s and says how to update",
    (v) => {
      fake(v);
      const r = check();
      expect(r.status).toBe(1);
      expect(r.stderr).toContain(
        `the host's Tailscale (${v}) is older than 1.106`,
      );
      expect(r.stderr).toContain("apt-get install --only-upgrade tailscale");
    },
  );

  it("stops when Tailscale is not installed", () => {
    fake(undefined);
    const r = check();
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("(not installed) is older than 1.106");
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
      expect(r.status).toBe(0);
      expect(r.stdout).toContain("tailscale: 1.104.7 is older than 1.106");
      expect(r.stdout).toContain("tailscale: 1.106.4 (minimum 1.106)");
      expect(calls()).toContain("--wait");
      expect(calls()).toContain("--unit=factory-tailscale-update");
      expect(calls()).toContain(
        "apt-get install -y -qq --only-upgrade tailscale",
      );
    });

    it("stops when the repository has nothing newer", () => {
      fake("1.104.7");
      fakeSystemdRun(undefined);
      const r = run();
      expect(r.status).toBe(1);
      expect(r.stderr).toContain("is older than 1.106");
    });

    it("touches nothing on a client that is current or missing", () => {
      fakeSystemdRun("9.9.9");
      fake("1.106.4");
      expect(run().status).toBe(0);
      fake(undefined);
      expect(run().status).toBe(1);
      expect(calls()).toBe("");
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
      expect(r.stdout.trim()).toBe(
        tailscaleVersionAtLeast(have, min) ? "yes" : "no",
      );
    }
  });
});
