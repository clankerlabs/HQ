import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { renderConverge } from "../src/host/converge.ts";
import { readHostFiles } from "../src/host/files.ts";
import { ENGINE_IMAGE_LABEL } from "../src/host/layout.ts";
import { HostSpecSchema } from "../src/schema/host.ts";
import { REPO_ROOT, localHost } from "./helpers/specs.ts";

/**
 * The converge of a host that is someone's own machine (`transport.provider: local`): the engine
 * checks the container engine and changes nothing it did not make. No package install, no service
 * restart, no kernel setting, no firewall, and only the engine's own images are ever pruned.
 */
const files = readHostFiles(REPO_ROOT);

/** The commands alone: comments of the shipped files may name a server's paths. */
const commands = (text: string) =>
  text
    .split("\n")
    .filter((l) => !l.trim().startsWith("#"))
    .join("\n")
    .replaceAll("${FACTORY_HOST_DIR:-/opt/factory}", "${FACTORY_HOST_DIR}");

describe("the converge of a machine the engine does not own", () => {
  const full = renderConverge({ spec: localHost(), ...files });
  const script = commands(full);

  it("installs nothing and restarts nothing", () => {
    for (const word of [
      "apt-get",
      "systemctl",
      "systemd-run",
      "cloud-init",
      "/etc/docker/daemon.json",
      "dockerd",
      "tailscale",
      "sysbox",
    ])
      assert.ok(!script.includes(word), script);
  });

  it("sets no kernel setting and writes no firewall", () => {
    assert.doesNotMatch(script, /\bsysctl\b/);
    assert.ok(!script.includes("/etc/sysctl.d"), script);
    assert.doesNotMatch(script, /\b(ufw|nft|iptables)\b/);
  });

  it("prunes only the engine's own images", () => {
    const prunes = script
      .split("\n")
      .filter((l) => /docker (image|system) prune/.test(l));
    assert.ok(prunes.length > 0);
    for (const line of prunes)
      assert.ok(line.includes(`--filter "label=${ENGINE_IMAGE_LABEL}"`), line);
    assert.doesNotMatch(
      script,
      /docker (system|volume|container|network) prune/,
    );
  });

  it("checks the container engine, refuses user-id remapping, and keeps its files in the host's folder", () => {
    assert.ok(
      script.includes("if ! docker version >/dev/null 2>&1; then"),
      script,
    );
    assert.ok(script.includes('if [ "$USERNS_NOW" != off ]; then'), script);
    assert.match(script, /^DIR='\/.+\/hq\/hosts\/local'$/m);
    assert.ok(!script.includes("/opt/factory"), script);
    assert.ok(script.includes('df -Pm "$DIR"'), script);
  });

  it("starts no Traefik and makes no network: those are resources of the host's stack", () => {
    // runtime/compose/host.ts declares them (test/runtime-compose-program.test.ts).
    assert.doesNotMatch(script, /docker compose\b.*\bup\b/);
    assert.ok(!script.includes("docker network create"), script);
    assert.ok(!script.includes("traefik.yml"), script);
  });

  it("publishes nothing at all: Traefik's one port is on the loopback, in the host's stack", () => {
    assert.doesNotMatch(full, /^\s*- "?(?:[\d.]+:)?\d+:\d+/m);
    assert.doesNotMatch(full, /\s-p\s+\d/);
  });

  it("leaves a pod nothing to publish: Traefik is its one way in, on every host", () => {
    // The pod compose has no `ports:` key on any host (the pod model has no published port and the
    // compose renderer writes none), so on a
    // host that is this machine the loopback Traefik of the host's stack is the only listener the engine opens.
    const golden = path.join(import.meta.dirname, "fixtures", "golden");
    for (const f of fs
      .readdirSync(golden)
      .filter((n) => n.endsWith(".compose.yml")))
      assert.doesNotMatch(
        fs.readFileSync(path.join(golden, f), "utf8"),
        /^\s*ports:/m,
      );
    for (const f of [
      ["pod", "model.ts"],
      ["pod", "build.ts"],
      ["runtime", "compose", "render.ts"],
    ])
      assert.doesNotMatch(
        fs.readFileSync(
          path.join(import.meta.dirname, "..", "src", ...f),
          "utf8",
        ),
        /\bports:\s*\[/,
      );
  });

  it("keeps port 80 when a tunnel is what reaches the machine", () => {
    const r = HostSpecSchema.safeParse({
      id: "local",
      namePrefix: "local",
      machine: { provider: "existing" },
      runtime: "compose",
      transport: { provider: "local", local: { port: 8080 } },
      ingress: {
        provider: "cloudflare-tunnel",
        accountId: "0123456789abcdef0123456789abcdef",
      },
      dns: { provider: "cloudflare", zones: ["acme.example"] },
      access: { provider: "none" },
      image: { namespace: "localhost/hq" },
      secrets: { provider: "orchestrator" },
      state: { backend: "file" },
    });
    assert.deepEqual(
      r.error?.issues.map((i) => i.path.join(".")),
      ["transport.local.port"],
    );
  });

  it("is a valid shell script", () => {
    const r = spawnSync("bash", ["-n"], { input: full, encoding: "utf8" });
    assert.equal(r.stderr, "");
    assert.equal(r.status, 0);
  });

  it("refuses a Sysbox install", () => {
    assert.throws(
      () => renderConverge({ spec: localHost(), ...files, sysbox: true }),
      { message: /installs nothing on a machine it does not own/ },
    );
  });

  it("names Podman as the reason when the engine is Podman: sysbox is Docker's", () => {
    assert.throws(
      () =>
        renderConverge({
          spec: { ...localHost(), containerEngine: "podman" },
          ...files,
          sysbox: true,
        }),
      { message: /`--sysbox`: sysbox is not available under Podman/ },
    );
  });
});
