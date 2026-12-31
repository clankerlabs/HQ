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
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { spawnSync } from "node:child_process";
import { read } from "./helpers/repository.ts";
import { TAILSCALE_APT_KEY_FINGERPRINT } from "../packages/orchestrator/src/host/apt-sources.ts";
import {
  TAILSCALE_MIN_VERSION,
  tailscaleVersionAtLeast,
} from "../packages/orchestrator/src/host/tailscale-pin.ts";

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
    assert.deepEqual(Object.keys(pin), ["minVersion"]);
    assert.equal(pin.minVersion, "1.106");
    assert.equal(TAILSCALE_MIN_VERSION, pin.minVersion);
  });

  it("the Feature installs from the stable repository and stops below the minimum; the default image hands it the pin file's number", () => {
    // The default stage copies the pin and passes its number as the Feature's option.
    assert.ok(
      DOCKERFILE.includes(
        "COPY images/base/tailscale.pin.json /tmp/factory-pins/tailscale.pin.json",
      ),
      DOCKERFILE,
    );
    assert.match(
      JOINED,
      /features\/src\/tailscale\s+"minVersion=\$\(jq -er '\.minVersion' \/tmp\/factory-pins\/tailscale\.pin\.json\)"/,
    );
    // The Feature's own default is the same number, for a pod that asks for the Feature alone.
    const meta = JSON.parse(read(`${FEATURE}/devcontainer-feature.json`)) as {
      options: { minVersion: { default: string } };
    };
    assert.equal(meta.options.minVersion.default, TAILSCALE_MIN_VERSION);
    // The key, its fingerprint and the source line come from the Feature's pin file, whose
    // fingerprint is the one the engine checks on a server.
    const apt = (
      JSON.parse(read(`${FEATURE}/sources.json`)) as {
        apt: {
          tailscale: { key: string; fingerprint: string; source: string };
        };
      }
    ).apt.tailscale;
    assert.equal(
      apt.key,
      "https://pkgs.tailscale.com/stable/debian/bookworm.noarmor.gpg",
    );
    assert.equal(apt.fingerprint, TAILSCALE_APT_KEY_FINGERPRINT);
    assert.equal(
      apt.source,
      "https://pkgs.tailscale.com/stable/debian bookworm main",
    );
    assert.ok(
      SCRIPT.includes(`fpr="$(jq -er '.apt.tailscale.fingerprint' "$pin")"`),
      SCRIPT,
    );
    assert.ok(SCRIPT.includes(`= "$fpr"`), SCRIPT);
    assert.ok(
      SCRIPT.includes(
        `echo "deb [signed-by=/usr/share/keyrings/tailscale-archive-keyring.gpg] $source"`,
      ),
      SCRIPT,
    );
    assert.ok(!SCRIPT.includes("tailscale-keyring.list"), SCRIPT);
    assert.doesNotMatch(SCRIPT, /pkgs\.tailscale\.com\/(unstable|track)/);
    // The script stops on any failure (`set -e`), and its last check refuses an old client.
    assert.match(SCRIPT, /^set -euo pipefail$/m);
    assert.ok(SCRIPT.includes(`min="\${MINVERSION:?`), SCRIPT);
    assert.ok(
      SCRIPT.indexOf("apt-get install -y --no-install-recommends tailscale") <
        SCRIPT.indexOf("exit 1"),
    );
    // No number is spelled as a condition.
    assert.doesNotMatch(SCRIPT, /1\.106/);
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
      assert.equal(run(ok).status, 0);
    for (const bad of ["1.105.9", "1.99.0", "1.6.0"]) {
      const r = run(bad);
      assert.equal(r.status, 1);
      assert.ok(
        r.stderr.includes(`tailscale ${bad} is older than 1.106`),
        r.stderr,
      );
    }
  });

  it("the control-plane runner installs an exact Tailscale from the stable repository that is at the minimum or later", () => {
    const wf = read(".github/workflows/orchestrator-deploy.yml");
    const pinned = /TAILSCALE_VERSION: "(\d+\.\d+\.\d+)"/.exec(wf)?.[1];
    assert.notEqual(pinned, undefined);
    assert.equal(tailscaleVersionAtLeast(pinned!), true);
    assert.ok(wf.includes("https://pkgs.tailscale.com/stable/ubuntu/"), wf);
    assert.ok(wf.includes('"tailscale=${TAILSCALE_VERSION}"'), wf);
    // The repository's key is checked against the same fingerprint the host's bootstrap pins, and the source line is written here.
    assert.ok(
      wf.includes(`TAILSCALE_APT_KEY_FPR: "${TAILSCALE_APT_KEY_FINGERPRINT}"`),
      wf,
    );
    assert.ok(wf.includes('= "$TAILSCALE_APT_KEY_FPR"'), wf);
    assert.ok(!wf.includes("tailscale-keyring.list"), wf);
  });

  describe("the two docs that say what it protects", () => {
    const section = (file: string, heading: string): string => {
      const text = read(file);
      const from = text.indexOf(heading);
      assert.ok(from > -1);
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
        assert.ok(text.includes(TAILSCALE_MIN_VERSION), text);
        assert.ok(text.includes("ML-KEM-768"), text);
        assert.ok(text.includes("X25519"), text);
      }
      assert.ok(byoc.includes("images/base/tailscale.pin.json"), byoc);
      assert.ok(hosts.includes("images/base/tailscale.pin.json"), hosts);
      assert.ok(
        byoc.includes("apt-get install --only-upgrade tailscale"),
        byoc,
      );
      assert.ok(hosts.includes("apt-get install --only-upgrade"), hosts);
      assert.ok(byoc.includes("hybrid-pq"), byoc);
      assert.ok(byoc.includes("1.106.4"), byoc);
    });

    it("state what stays classical once, as the key types the client's own page names", () => {
      assert.ok(byoc.includes("X25519"), byoc);
      assert.ok(byoc.includes("Ed25519"), byoc);
      assert.ok(byoc.includes("ECDSA P-256"), byoc);
      assert.ok(!hosts.includes("Ed25519"), hosts);
    });

    it("keep the public voice: no dash, no hedge", () => {
      for (const text of [byoc, hosts]) {
        assert.doesNotMatch(text, /[\u2014\u2013]/);
        assert.doesNotMatch(
          text,
          /\b(not yet|may not|might not|do not assume|don't assume|planned|untested|not tested|coming soon|eventually)\b/i,
        );
      }
    });
  });
});
