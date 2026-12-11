import * as fs from "node:fs";
import * as path from "node:path";
import * as yaml from "yaml";
import { renderCloudInit } from "../src/host/cloud-init.js";
import {
  CLOUDFLARED_IMAGE,
  CLOUDFLARED_IMAGE_PINNED,
  TRAEFIK_IMAGE,
  TRAEFIK_IMAGE_PINNED,
} from "../src/host/layout.js";
import {
  freshSpec,
  LEAK_CANARIES,
  loadSpec,
  REPO_ROOT,
} from "./helpers/specs.js";

/**
 * The rendered first-boot script is a GOLDEN because it is what every NEW
 * server boots with, so a change here must be a deliberate fixture update:
 * UPDATE_GOLDEN=1 pnpm exec jest cloud-init. (A running server is never
 * replaced over an edit: `userData` is an ignored input, test/apt-sources.test.ts.)
 */
const GOLDEN_DIR = path.join(__dirname, "fixtures", "golden");

/** A second invented host (fixtures/manifests/hosts/tailnet-only.yml), beside the fresh one. */
const tailnetOnlySpec = () =>
  loadSpec(
    path.join(__dirname, "fixtures", "manifests", "hosts", "tailnet-only.yml"),
  );

describe("cloud-init", () => {
  it.each([
    ["tailnet-only", tailnetOnlySpec],
    ["fresh-acme-hel1", () => freshSpec()],
  ])("%s renders byte-identically to its golden", (name, spec) => {
    const file = path.join(GOLDEN_DIR, `cloud-init.${name}.sh`);
    const text = renderCloudInit(spec());
    if (process.env.UPDATE_GOLDEN) fs.writeFileSync(file, text);
    expect(text).toBe(fs.readFileSync(file, "utf8"));
  });

  it("is a plain string with NO secret and no OAuth client in it", () => {
    const text = renderCloudInit(tailnetOnlySpec());
    expect(typeof text).toBe("string");
    for (const canary of LEAK_CANARIES) expect(text).not.toContain(canary);
    expect(text).not.toMatch(
      /TS_OAUTH|oauth\/token|tailnet\/-\/keys|tailscale up|--token|TUNNEL_TOKEN|cloudflared.*run/,
    );
    // It installs the daemons and pre-pulls the pinned images, nothing more.
    expect(text).toContain("apt-get install -y -qq docker-ce");
    expect(text).toContain("apt-get install -y -qq tailscale");
    expect(text).toContain(`docker pull ${TRAEFIK_IMAGE}`);
    expect(text).toContain(`docker pull ${CLOUDFLARED_IMAGE}`);
  });

  it("every host uses /opt/factory (one layout)", () => {
    expect(renderCloudInit(tailnetOnlySpec())).toContain(
      "mkdir -p /opt/factory/dynamic",
    );
    expect(renderCloudInit(freshSpec())).toContain(
      "mkdir -p /opt/factory/dynamic",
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
    expect(compose.services.traefik.image).toBe(TRAEFIK_IMAGE_PINNED);
    expect(TRAEFIK_IMAGE).toMatch(/^traefik:v\d+\.\d+\.\d+$/);
    expect(CLOUDFLARED_IMAGE).toMatch(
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
      expect(compose.services.traefik.image).toBe(TRAEFIK_IMAGE_PINNED);
    }
    expect(TRAEFIK_IMAGE_PINNED).toMatch(
      new RegExp(`^${TRAEFIK_IMAGE}@sha256:[0-9a-f]{64}$`),
    );
    expect(CLOUDFLARED_IMAGE_PINNED).toMatch(
      new RegExp(`^${CLOUDFLARED_IMAGE}@sha256:[0-9a-f]{64}$`),
    );
    // The pre-pull in the host's user data stays the bare tags.
    const text = renderCloudInit(tailnetOnlySpec());
    expect(text).not.toContain("@sha256");
  });

  it("packages/orchestrator/host/traefik.yml is the file-provider-only, HTTP-only definition", () => {
    const t = yaml.parse(
      fs.readFileSync(
        path.join(REPO_ROOT, "packages", "orchestrator", "host", "traefik.yml"),
        "utf8",
      ),
    );
    expect(Object.keys(t.providers)).toEqual(["file"]);
    expect(t.providers.file).toEqual({
      directory: "/etc/traefik/dynamic",
      watch: true,
    });
    expect(Object.keys(t.entryPoints)).toEqual(["web"]);
    expect(t.entryPoints.web.address).toBe(":80");
    expect(t.api?.dashboard).toBe(false);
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
    expect(JSON.stringify(compose)).not.toContain("docker.sock");
  });
});
