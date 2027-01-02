/**
 * The host's signature check of a registry image (`host/signed-images.ts`), EXECUTED: the bash
 * function runs under a `docker` stub that plays the registry (a pull), Docker's image store (the
 * digest the registry gave) and cosign (a `docker run` of the pinned image). What it decides is run,
 * not read: a pull that fails, an image with no registry digest, a signature cosign refuses, and the
 * one way through, which prints the image pinned to the digest that was checked.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { tempDir } from "@clankerlabs/common/testing";
import {
  COSIGN_IMAGE,
  SIGNATURE_ISSUER,
  SIGNED_IMAGE_FUNCTION,
  parseSignedImages,
  renderSignedImagesScript,
  resolveSignedImages,
  signedImageCall,
  signerIdentityPattern,
} from "../src/host/signed-images.ts";
import type { SshRunner, SshTarget } from "../src/transport/ssh.ts";

const DIGEST = `sha256:${"a".repeat(64)}`;

/**
 * `docker`: `pull` fails on `pull-fails` and reports the registry's `digest` unless `no-digest`; the
 * host holds the checker (cosign's image) unless `no-checker`, whose pull fails on `checker-pull-fails`;
 * `run` (cosign) fails on `unsigned`.
 */
const DOCKER = `#!/bin/bash
ST="\${DOCKER_STUB_STATE:?}"
printf '%s\\n' "$*" >> "$ST/calls"
case "$1" in
  login) cat >/dev/null; exit 0 ;;
  image) [ -e "$ST/no-checker" ] && { echo "Error: No such image: \${@: -1}" >&2; exit 1; }; exit 0 ;;
  pull)
    if [ "\${@: -1}" = "${COSIGN_IMAGE}" ]; then
      [ -e "$ST/checker-pull-fails" ] && { echo "Error response from daemon: denied" >&2; exit 1; }
      exit 0
    fi
    [ -e "$ST/pull-fails" ] && { echo "Error response from daemon: pull access denied" >&2; exit 1; }
    echo "1: Pulling from acme/factory-base"
    [ -e "$ST/no-digest" ] || echo "Digest: $(cat "$ST/digest")"
    echo "Status: Image is up to date for \${@: -1}"
    echo "\${@: -1}"
    exit 0 ;;
  run)
    printf '%s\\n' "$*" > "$ST/run"
    [ -e "$ST/unsigned" ] && { echo "Error: no signatures found" >&2; echo "error during command execution: no signatures found" >&2; exit 10; }
    exit 0 ;;
esac
exit 0
`;

function host(flags: string[] = [], env: Record<string, string> = {}) {
  const dir = tempDir("signed-images-");
  const bin = path.join(dir, "bin");
  const st = path.join(dir, "state");
  fs.mkdirSync(bin);
  fs.mkdirSync(st);
  fs.writeFileSync(path.join(bin, "docker"), DOCKER, { mode: 0o755 });
  fs.writeFileSync(path.join(st, "digest"), DIGEST);
  for (const f of flags) fs.writeFileSync(path.join(st, f), "");
  const run = (body: string) => {
    const r = spawnSync("bash", ["-c", `set -euo pipefail\n${body}`], {
      encoding: "utf8",
      env: {
        PATH: `${bin}:${process.env.PATH}`,
        HOME: path.join(dir, "home"),
        DOCKER_STUB_STATE: st,
        ...env,
      },
    });
    const read = (f: string) =>
      fs.existsSync(path.join(st, f))
        ? fs.readFileSync(path.join(st, f), "utf8")
        : "";
    return { ...r, calls: read("calls"), cosign: read("run") };
  };
  return { dir, run };
}

const REF = "ghcr.io/acme/factory-base:6";
const call = signedImageCall(REF, "acme/hq@main");

describe("the signer's identity", () => {
  /** What cosign does with `--certificate-identity-regexp`: Go's RE2, whose `(?i:…)` group is a JS `i` flag on its part. */
  const accepts = (signer: string, identity: string) => {
    const pattern = signerIdentityPattern(signer);
    const m = /^\^\(\?i:(.*)\)(@refs\/heads\/.*)\$$/.exec(pattern)!;
    return (
      new RegExp(`^${m[1]}$`, "i").test(identity.split("@")[0]!) &&
      new RegExp(`^${m[2]}$`).test(`@${identity.split("@").slice(1).join("@")}`)
    );
  };
  const WORKFLOW = "https://github.com/acme/hq/.github/workflows/images.yml";

  it("is the signer's images workflow on the signer's ONE branch, quoted for a regular expression", () => {
    assert.equal(
      signerIdentityPattern("acme/hq@main"),
      "^(?i:https://github\\.com/acme/hq/\\.github/workflows/images\\.yml)@refs/heads/main$",
    );
    assert.ok(
      signerIdentityPattern("Acme-Labs/hq.repo@release/1.x").includes(
        "Acme-Labs/hq\\.repo/",
      ),
    );
    assert.match(
      signerIdentityPattern("Acme-Labs/hq.repo@release/1.x"),
      /@refs\/heads\/release\/1\\\.x\$$/,
    );
  });

  it("accepts the pipeline on its branch and refuses the same workflow file on any other branch, tag or pull request", () => {
    assert.equal(accepts("acme/hq@main", `${WORKFLOW}@refs/heads/main`), true);
    // Anyone with write access can edit images.yml on a branch of their own and run it by hand: that
    // run signs as THAT branch, and no host that trusts `acme/hq@main` accepts it.
    for (const ref of [
      "refs/heads/feature",
      "refs/heads/main2",
      "refs/heads/xmain",
      "refs/heads/main/x",
      "refs/heads/Main",
      "refs/tags/v1.0.0",
      "refs/pull/7/merge",
    ])
      assert.equal(accepts("acme/hq@main", `${WORKFLOW}@${ref}`), false);
    // Another repository or workflow on the same branch is refused too.
    assert.equal(
      accepts(
        "acme/hq@main",
        "https://github.com/acme/other/.github/workflows/images.yml@refs/heads/main",
      ),
      false,
    );
  });

  it("refuses anything that is not a repository and a branch", () => {
    for (const bad of [
      "acme",
      "acme/hq",
      "acme/hq/x@main",
      "acme/hq$@main",
      "../x@main",
      "acme/h q@main",
      "acme/hq@",
      "acme/hq@ma in",
      "acme/hq@a..b",
    ])
      assert.throws(() => signerIdentityPattern(bad), {
        message: /not a signer/,
      });
  });
});

describe("hq_signed_image, executed", () => {
  it("pulls by tag, checks the digest the registry gave, and prints the image pinned to it", () => {
    const h = host();
    const r = h.run(`${SIGNED_IMAGE_FUNCTION}${call}`);
    assert.equal(r.status, 0);
    assert.equal(r.stdout, `${REF}@${DIGEST}\n`);
    assert.ok(
      r.stderr.includes(`verified ${REF} ${DIGEST} (signed by acme/hq@main)`),
      r.stderr,
    );
    assert.equal(r.calls.split("\n")[0], `pull ${REF}`);
    // cosign checks the DIGEST, from the pinned image, on the host's network, read-only.
    assert.ok(r.cosign.includes(`${COSIGN_IMAGE} verify`), r.cosign);
    assert.ok(
      r.cosign.includes(
        `--certificate-oidc-issuer ${SIGNATURE_ISSUER} --certificate-identity-regexp ${signerIdentityPattern("acme/hq@main")} ghcr.io/acme/factory-base@${DIGEST}`,
      ),
      r.cosign,
    );
    assert.match(
      r.cosign,
      /^run --rm --network host --read-only --tmpfs \/tmp/,
    );
    // No Docker login and no CA file on this host: nothing is mounted.
    assert.ok(!r.cosign.includes("hq-docker"), r.cosign);
    assert.ok(!r.cosign.includes("hq-ca.pem"), r.cosign);
  });

  it("refuses an image cosign finds no signature on, naming the image, the digest, the signer and cosign's reason", () => {
    const h = host(["unsigned"]);
    const r = h.run(`${SIGNED_IMAGE_FUNCTION}${call}`);
    assert.notEqual(r.status, 0);
    assert.equal(r.stdout, "");
    assert.ok(
      r.stderr.includes(
        `::error::${REF} (${DIGEST}) carries no signature from acme/hq@main's image pipeline`,
      ),
      r.stderr,
    );
    assert.match(
      r.stderr,
      /: error during command execution: no signatures found$/m,
    );
  });

  it("pulls the checker by its digest when the host does not hold it, and then checks", () => {
    const h = host(["no-checker"]);
    const r = h.run(`${SIGNED_IMAGE_FUNCTION}${call}`);
    assert.equal(r.status, 0);
    assert.ok(
      r.calls.includes(`image inspect ${COSIGN_IMAGE}\npull ${COSIGN_IMAGE}\n`),
      r.calls,
    );
    assert.ok(r.cosign.includes(`${COSIGN_IMAGE} verify`), r.cosign);
  });

  it("a checker that cannot be pulled refuses the image and says so, never that the image is unsigned", () => {
    const h = host(["no-checker", "checker-pull-fails"]);
    const r = h.run(`${SIGNED_IMAGE_FUNCTION}${call}`);
    assert.notEqual(r.status, 0);
    assert.equal(r.stdout, "");
    assert.ok(
      r.stderr.includes(
        `::error::could not pull the signature checker ${COSIGN_IMAGE}, so ${REF} is not checked and this host does not run it: Error response from daemon: denied`,
      ),
      r.stderr,
    );
    assert.ok(!r.stderr.includes("carries no signature"), r.stderr);
    assert.equal(r.cosign, "");
  });

  it("refuses when the pull fails, before any check", () => {
    const h = host(["pull-fails"]);
    const r = h.run(`${SIGNED_IMAGE_FUNCTION}${call}`);
    assert.notEqual(r.status, 0);
    assert.ok(
      r.stderr.includes(
        `::error::could not pull ${REF}: Error response from daemon: pull access denied`,
      ),
      r.stderr,
    );
    assert.equal(r.cosign, "");
  });

  it("refuses a pull that reports no digest: there is nothing to check a signature on", () => {
    const h = host(["no-digest"]);
    const r = h.run(`${SIGNED_IMAGE_FUNCTION}${call}`);
    assert.notEqual(r.status, 0);
    assert.ok(r.stderr.includes("reported no digest"), r.stderr);
    assert.equal(r.cosign, "");
  });

  it("checks the repository at the digest, whatever registry port or path the name has", () => {
    const h = host();
    const ref = "registry.acme.example:5000/team/hq/factory-base:6";
    const r = h.run(
      `${SIGNED_IMAGE_FUNCTION}${signedImageCall(ref, "acme/hq@main")}`,
    );
    assert.equal(r.status, 0);
    assert.equal(r.stdout, `${ref}@${DIGEST}\n`);
    assert.match(
      r.cosign,
      new RegExp(
        ` registry\\.acme\\.example:5000/team/hq/factory-base@${DIGEST}\n$`,
      ),
    );
  });

  it("hands cosign the run's Docker login and the host's CA file, read-only, and the proxy variables by name", () => {
    const h = host();
    const cfg = path.join(h.dir, "cfg");
    fs.mkdirSync(cfg);
    fs.writeFileSync(path.join(cfg, "config.json"), "{}");
    const ca = path.join(h.dir, "ca.pem");
    fs.writeFileSync(ca, "not a real certificate");
    const r = h.run(
      `export DOCKER_CONFIG=${cfg} SSL_CERT_FILE=${ca}\n${SIGNED_IMAGE_FUNCTION}${call}`,
    );
    assert.equal(r.status, 0);
    assert.ok(
      r.cosign.includes(
        `-v ${cfg}/config.json:/etc/hq-docker/config.json:ro -e DOCKER_CONFIG=/etc/hq-docker`,
      ),
      r.cosign,
    );
    assert.ok(
      r.cosign.includes(
        `-v ${ca}:/etc/hq-ca.pem:ro -e SSL_CERT_FILE=/etc/hq-ca.pem`,
      ),
      r.cosign,
    );
    assert.ok(r.cosign.includes("-e HTTPS_PROXY -e https_proxy"), r.cosign);
    assert.ok(!r.cosign.includes("not a real certificate"), r.cosign);
  });
});

describe("the check as one script, and its answer", () => {
  it("checks each image, logs in inside a throwaway config over stdin, and prints one pinned line each", () => {
    const script = renderSignedImagesScript(
      [REF, "ghcr.io/acme/factory-gateway:v2.0.0"],
      "acme/hq@main",
      { host: "ghcr.io", user: "alice", token: "ghp_token" },
    );
    assert.ok(
      script.includes(
        "printf '%s' 'ghp_token' | docker login 'ghcr.io' -u 'alice' --password-stdin",
      ),
      script,
    );
    assert.match(script, /trap 'rm -rf "\$DOCKER_CONFIG"' EXIT/);
    const h = host();
    const r = h.run(script);
    assert.equal(r.status, 0);
    assert.deepEqual(
      parseSignedImages([REF, "ghcr.io/acme/factory-gateway:v2.0.0"], r.stdout),
      new Map([
        [REF, `${REF}@${DIGEST}`],
        [
          "ghcr.io/acme/factory-gateway:v2.0.0",
          `ghcr.io/acme/factory-gateway:v2.0.0@${DIGEST}`,
        ],
      ]),
    );
  });

  it("a refusal fails the whole script, so nothing after it runs", () => {
    const h = host(["unsigned"]);
    const r = h.run(
      `${renderSignedImagesScript([REF], "acme/hq@main")}echo after`,
    );
    assert.notEqual(r.status, 0);
    assert.ok(!r.stdout.includes("after"), r.stdout);
  });

  it("an answer with no digest for an image asked for is an error, never the image unpinned", () => {
    assert.throws(() => parseSignedImages([REF], ""), {
      message: /printed no digest/,
    });
    assert.throws(
      () => parseSignedImages([REF], `hq-signed-image ${REF}@sha256:short\n`),
      { message: /printed no digest/ },
    );
  });
});

describe("resolveSignedImages", () => {
  const target = { host: "h" } as SshTarget;
  const recording = (answer: (script: string) => string) => {
    const scripts: string[] = [];
    const ssh: SshRunner = {
      run: async (_t, script) => {
        scripts.push(script);
        return answer(script);
      },
      waitReady: async () => {},
    };
    return { ssh, scripts };
  };

  it("checks only the registry images, with the host's signer; a machine image runs as it is", async () => {
    const { ssh, scripts } = recording(
      () => `pulled\nhq-signed-image ${REF}@${DIGEST}\n`,
    );
    const got = await resolveSignedImages(
      { image: { namespace: "ghcr.io/acme", signedBy: "acme/hq@main" } },
      [REF, "localhost/hq/factory-gateway:v1"],
      { ssh, target },
    );
    assert.equal(got.get(REF), `${REF}@${DIGEST}`);
    assert.equal(
      got.get("localhost/hq/factory-gateway:v1"),
      "localhost/hq/factory-gateway:v1",
    );
    assert.equal(scripts.length, 1);
    assert.ok(scripts[0]?.includes(`hq_signed_image '${REF}' 'acme/hq@main'`));
    assert.ok(!scripts[0]?.includes("localhost/hq"));
  });

  it("asks the host nothing when every image is built on the machine", async () => {
    const { ssh, scripts } = recording(() => "");
    await resolveSignedImages(
      { image: { namespace: "localhost/hq" } },
      ["localhost/hq/factory-base:6"],
      { ssh, target },
    );
    assert.deepEqual(scripts, []);
  });

  it("a host that names a registry image and no signer is refused, never given the replica's", async () => {
    const { ssh, scripts } = recording(() => "");
    for (const spec of [
      { image: { netImage: "registry.example/acme/factory-base:6" } },
      { image: { namespace: "ghcr.io/acme" } },
      { gateway: { image: "registry.example/acme/factory-gateway" } },
    ])
      await assert.rejects(resolveSignedImages(spec, [REF], { ssh, target }), {
        message: /says who signs the images it runs/,
      });
    assert.deepEqual(scripts, []);
  });
});
