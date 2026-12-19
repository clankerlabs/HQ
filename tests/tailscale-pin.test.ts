/**
 * The oldest Tailscale this replica runs is named in ONE place, `images/base/tailscale.pin.json`.
 *
 * From Tailscale 1.106, two devices that both run it use a hybrid post-quantum key exchange
 * (ML-KEM-768 with X25519). The base image must carry such a client, so its build stops below the
 * minimum; the base-image CI job reads the same file back from the built image. The host's first-boot
 * script, its converge and the report of a pod's connection run away from the repository, so they take
 * the number from the engine's constant (`tailscale-pin.ts`), which the first test holds equal to the
 * pin file (packages/orchestrator/test/apt-sources.test.ts and key-exchange.test.ts hold those). Neither
 * the Dockerfile nor the workflow spells the number as a condition: a bump is one edit of the pin file
 * and one of the constant, and the test fails until both agree.
 */
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { TAILSCALE_APT_KEY_FINGERPRINT } from "../packages/orchestrator/src/host/apt-sources.js";
import {
  TAILSCALE_MIN_VERSION,
  tailscaleVersionAtLeast,
} from "../packages/orchestrator/src/tailscale-pin.js";

const ROOT = path.resolve(__dirname, "..");
const read = (p: string) => fs.readFileSync(path.join(ROOT, p), "utf8");
const PIN_FILE = "images/base/tailscale.pin.json";
const DOCKERFILE = read("images/base/Dockerfile");
/** The Dockerfile's instructions with their line continuations joined. */
const JOINED = DOCKERFILE.replace(/\\\n/g, " ");
/** The `tailscale` Feature (images/features/src/tailscale): the install, and the pins it reads. */
const FEATURE = "images/features/src/tailscale";
const SCRIPT = read(`${FEATURE}/install.sh`);

describe("the Tailscale minimum", () => {
  it("is one number in the pin file, and the engine's constant (for programs that run away from the repository) is that number", () => {
    const pin = JSON.parse(read(PIN_FILE)) as Record<string, unknown>;
    expect(Object.keys(pin)).toEqual(["minVersion"]);
    expect(pin.minVersion).toBe("1.106");
    expect(TAILSCALE_MIN_VERSION).toBe(pin.minVersion);
  });

  it("the Feature installs from the stable repository and stops below the minimum; the default image hands it the pin file's number", () => {
    // The default stage copies the pin and passes its number as the Feature's option.
    expect(DOCKERFILE).toContain(
      "COPY images/base/tailscale.pin.json /tmp/factory-pins/tailscale.pin.json",
    );
    expect(JOINED).toMatch(
      /features\/src\/tailscale\s+"minVersion=\$\(jq -er '\.minVersion' \/tmp\/factory-pins\/tailscale\.pin\.json\)"/,
    );
    // The Feature's own default is the same number, for a pod that asks for the Feature alone.
    const meta = JSON.parse(read(`${FEATURE}/devcontainer-feature.json`)) as {
      options: { minVersion: { default: string } };
    };
    expect(meta.options.minVersion.default).toBe(TAILSCALE_MIN_VERSION);
    // The key, its fingerprint and the source line come from the Feature's pin file, whose
    // fingerprint is the one the engine checks on a server.
    const apt = (
      JSON.parse(read(`${FEATURE}/sources.json`)) as {
        apt: {
          tailscale: { key: string; fingerprint: string; source: string };
        };
      }
    ).apt.tailscale;
    expect(apt.key).toBe(
      "https://pkgs.tailscale.com/stable/debian/bookworm.noarmor.gpg",
    );
    expect(apt.fingerprint).toBe(TAILSCALE_APT_KEY_FINGERPRINT);
    expect(apt.source).toBe(
      "https://pkgs.tailscale.com/stable/debian bookworm main",
    );
    expect(SCRIPT).toContain(
      `fpr="$(jq -er '.apt.tailscale.fingerprint' "$pin")"`,
    );
    expect(SCRIPT).toContain(`= "$fpr"`);
    expect(SCRIPT).toContain(
      `echo "deb [signed-by=/usr/share/keyrings/tailscale-archive-keyring.gpg] $source"`,
    );
    expect(SCRIPT).not.toContain("tailscale-keyring.list");
    expect(SCRIPT).not.toMatch(/pkgs\.tailscale\.com\/(unstable|track)/);
    // The script stops on any failure (`set -e`), and its last check refuses an old client.
    expect(SCRIPT).toMatch(/^set -euo pipefail$/m);
    expect(SCRIPT).toContain(`min="\${MINVERSION:?`);
    expect(
      SCRIPT.indexOf("apt-get install -y --no-install-recommends tailscale"),
    ).toBeLessThan(SCRIPT.indexOf("exit 1"));
    // No number is spelled as a condition.
    expect(SCRIPT).not.toMatch(/1\.106/);
  });

  it("the check the Feature runs refuses a version below the minimum and accepts the minimum and later", () => {
    const check = /if \[ "\$\(printf[\s\S]*?\nfi\b/.exec(SCRIPT)![0];
    const run = (have: string) =>
      spawnSync(
        "bash",
        ["-c", `min=${TAILSCALE_MIN_VERSION}\nhave=${have}\n${check}`],
        { encoding: "utf8" },
      );
    for (const ok of ["1.106.4", "1.106", "1.107.0", "2.0.0"])
      expect(run(ok).status).toBe(0);
    for (const bad of ["1.105.9", "1.99.0", "1.6.0"]) {
      const r = run(bad);
      expect(r.status).toBe(1);
      expect(r.stderr).toContain(`tailscale ${bad} is older than 1.106`);
    }
  });

  it("the control-plane runner installs an exact Tailscale from the stable repository that is at the minimum or later", () => {
    const wf = read(".github/workflows/orchestrator-deploy.yml");
    const pinned = /TAILSCALE_VERSION: "(\d+\.\d+\.\d+)"/.exec(wf)?.[1];
    expect(pinned).toBeDefined();
    expect(tailscaleVersionAtLeast(pinned!)).toBe(true);
    expect(wf).toContain("https://pkgs.tailscale.com/stable/ubuntu/");
    expect(wf).toContain('"tailscale=${TAILSCALE_VERSION}"');
    // The repository's key is checked against the same fingerprint the host's bootstrap pins, and the source line is written here.
    expect(wf).toContain(
      `TAILSCALE_APT_KEY_FPR: "${TAILSCALE_APT_KEY_FINGERPRINT}"`,
    );
    expect(wf).toContain('= "$TAILSCALE_APT_KEY_FPR"');
    expect(wf).not.toContain("tailscale-keyring.list");
  });

  describe("the two docs that say what it protects", () => {
    const section = (file: string, heading: string): string => {
      const text = read(file);
      const from = text.indexOf(heading);
      expect(from).toBeGreaterThan(-1);
      const rest = text.slice(from + heading.length);
      const next = rest.search(/\n#{2,3} /);
      return next === -1 ? rest : rest.slice(0, next);
    };
    const byoc = section(
      "docs/byoc.md",
      "## What the private network protects",
    );
    const hosts = section(
      "docs/hosts.md",
      "### The private network's client version",
    );

    it("name the minimum, the pin file, the update command and the hybrid exchange", () => {
      for (const text of [byoc, hosts]) {
        expect(text).toContain(TAILSCALE_MIN_VERSION);
        expect(text).toContain("ML-KEM-768");
        expect(text).toContain("X25519");
      }
      expect(byoc).toContain("images/base/tailscale.pin.json");
      expect(hosts).toContain("images/base/tailscale.pin.json");
      expect(byoc).toContain("apt-get install --only-upgrade tailscale");
      expect(hosts).toContain("apt-get install --only-upgrade");
      expect(byoc).toContain("hybrid-pq");
      expect(byoc).toContain("1.106.4");
    });

    it("state what stays classical once, as the key types the client's own page names", () => {
      expect(byoc).toContain("X25519");
      expect(byoc).toContain("Ed25519");
      expect(byoc).toContain("ECDSA P-256");
      expect(hosts).not.toContain("Ed25519");
    });

    it("keep the public voice: no dash, no hedge", () => {
      for (const text of [byoc, hosts]) {
        expect(text).not.toMatch(/[\u2014\u2013]/);
        expect(text).not.toMatch(
          /\b(not yet|may not|might not|do not assume|don't assume|planned|untested|not tested|coming soon|eventually)\b/i,
        );
      }
    });
  });
});
