import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as fs from "node:fs";
import * as path from "node:path";
import * as yaml from "yaml";
import { renderCloudInit } from "../src/host/cloud-init.ts";
import {
  CLOUDFLARED_IMAGE,
  CLOUDFLARED_IMAGE_PINNED,
  TRAEFIK_IMAGE,
  TRAEFIK_IMAGE_PINNED,
} from "../src/host/layout.ts";
import {
  freshSpec,
  LEAK_CANARIES,
  loadSpec,
  REPO_ROOT,
} from "./helpers/specs.ts";

/**
 * The rendered first-boot script is a GOLDEN because it is what every NEW
 * server boots with, so a change here must be a deliberate fixture update:
 * UPDATE_GOLDEN=1 node --test packages/orchestrator/test/cloud-init.golden.test.ts. (A running server is never
 * replaced over an edit: `userData` is an ignored input, test/apt-sources.test.ts.)
 */
const GOLDEN_DIR = path.join(import.meta.dirname, "fixtures", "golden");

/** A second invented host (fixtures/manifests/hosts/tailnet-only.yml), beside the fresh one. */
const tailnetOnlySpec = () =>
  loadSpec(
    path.join(
      import.meta.dirname,
      "fixtures",
      "manifests",
      "hosts",
      "tailnet-only.yml",
    ),
  );

describe("cloud-init", () => {
  for (const [name, spec] of [
    ["tailnet-only", tailnetOnlySpec],
    ["fresh-acme-hel1", () => freshSpec()],
  ] as const)
    it(`${name} renders byte-identically to its golden`, () => {
      const file = path.join(GOLDEN_DIR, `cloud-init.${name}.sh`);
      const text = renderCloudInit(spec());
      if (process.env.UPDATE_GOLDEN) fs.writeFileSync(file, text);
      assert.equal(text, fs.readFileSync(file, "utf8"));
    });

  it("is a plain string with NO secret and no OAuth client in it", () => {
    const text = renderCloudInit(tailnetOnlySpec());
    assert.equal(typeof text, "string");
    for (const canary of LEAK_CANARIES) assert.ok(!text.includes(canary), text);
    assert.doesNotMatch(
      text,
      /TS_OAUTH|oauth\/token|tailnet\/-\/keys|tailscale up|--token|TUNNEL_TOKEN|cloudflared.*run/,
    );
    // It installs the daemons and pre-pulls the pinned images, nothing more.
    assert.ok(text.includes("apt-get install -y -qq docker-ce"), text);
    assert.ok(text.includes("apt-get install -y -qq tailscale"), text);
    assert.ok(text.includes(`docker pull ${TRAEFIK_IMAGE}`), text);
    assert.ok(text.includes(`docker pull ${CLOUDFLARED_IMAGE}`), text);
  });

  it("every host uses /opt/factory (one layout)", () => {
    assert.ok(
      renderCloudInit(tailnetOnlySpec()).includes(
        "mkdir -p /opt/factory/dynamic",
      ),
    );
    assert.ok(
      renderCloudInit(freshSpec()).includes("mkdir -p /opt/factory/dynamic"),
    );
  });

  it("image pins: packages/orchestrator/host/docker-compose.traefik.yml and layout.ts spell the same traefik tag, and neither is :latest", () => {
    const compose = yaml.parse(
      fs.readFileSync(
        path.join(
          REPO_ROOT,
          "packages",
          "orchestrator",
          "host",
          "docker-compose.traefik.yml",
        ),
        "utf8",
      ),
    );
    assert.equal(compose.services.traefik.image, TRAEFIK_IMAGE_PINNED);
    assert.match(TRAEFIK_IMAGE, /^traefik:v\d+\.\d+\.\d+$/);
    assert.match(
      CLOUDFLARED_IMAGE,
      /^cloudflare\/cloudflared:\d{4}\.\d+\.\d+$/,
    );
  });

  it("what a host RUNS is named by digest — both traefik compose files and the cloudflared pin — while cloud-init keeps its bare tags (user data is byte-pinned)", () => {
    for (const file of [
      "docker-compose.traefik.yml",
      "docker-compose.traefik.direct.yml",
    ]) {
      const compose = yaml.parse(
        fs.readFileSync(
          path.join(REPO_ROOT, "packages", "orchestrator", "host", file),
          "utf8",
        ),
      );
      assert.equal(compose.services.traefik.image, TRAEFIK_IMAGE_PINNED);
    }
    assert.match(
      TRAEFIK_IMAGE_PINNED,
      new RegExp(`^${TRAEFIK_IMAGE}@sha256:[0-9a-f]{64}$`),
    );
    assert.match(
      CLOUDFLARED_IMAGE_PINNED,
      new RegExp(`^${CLOUDFLARED_IMAGE}@sha256:[0-9a-f]{64}$`),
    );
    // The pre-pull in the host's user data stays the bare tags.
    const text = renderCloudInit(tailnetOnlySpec());
    assert.ok(!text.includes("@sha256"), text);
  });

  it("packages/orchestrator/host/traefik.yml is the file-provider-only, HTTP-only definition", () => {
    const t = yaml.parse(
      fs.readFileSync(
        path.join(REPO_ROOT, "packages", "orchestrator", "host", "traefik.yml"),
        "utf8",
      ),
    );
    assert.deepEqual(Object.keys(t.providers), ["file"]);
    assert.deepEqual(t.providers.file, {
      directory: "/etc/traefik/dynamic",
      watch: true,
    });
    assert.deepEqual(Object.keys(t.entryPoints), ["web"]);
    assert.equal(t.entryPoints.web.address, ":80");
    assert.equal(t.api?.dashboard, false);
    const compose = yaml.parse(
      fs.readFileSync(
        path.join(
          REPO_ROOT,
          "packages",
          "orchestrator",
          "host",
          "docker-compose.traefik.yml",
        ),
        "utf8",
      ),
    );
    assert.ok(!JSON.stringify(compose).includes("docker.sock"));
  });
});
