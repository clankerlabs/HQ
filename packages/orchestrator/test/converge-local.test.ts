import * as fs from "node:fs";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { renderConverge } from "../src/host/converge.js";
import { readHostFiles } from "../src/host/files.js";
import { ENGINE_IMAGE_LABEL } from "../src/host/layout.js";
import { HostSpecSchema, type HostSpecInput } from "../src/schema/host.js";
import { REPO_ROOT } from "./helpers/specs.js";

/**
 * The converge of a host that is someone's own machine (`transport.provider: local`): the engine
 * checks the container engine and changes nothing it did not make. No package install, no service
 * restart, no kernel setting, no firewall, and only the engine's own images are ever pruned.
 */
const files = readHostFiles(REPO_ROOT);
const thisMachine = (over: Record<string, unknown> = {}) =>
  HostSpecSchema.parse({
    id: "local",
    namePrefix: "local",
    machine: { provider: "existing" },
    runtime: "compose",
    transport: { provider: "local" },
    ingress: { provider: "none" },
    access: { provider: "none" },
    secrets: { provider: "orchestrator" },
    state: { provider: "orchestrator", orchestrator: { backend: "file" } },
    ...over,
  } as HostSpecInput);

/** The commands alone: comments of the shipped files may name a server's paths. */
const commands = (text: string) =>
  text
    .split("\n")
    .filter((l) => !l.trim().startsWith("#"))
    .join("\n")
    .replaceAll("${FACTORY_HOST_DIR:-/opt/factory}", "${FACTORY_HOST_DIR}");

describe("the converge of a machine the engine does not own", () => {
  const full = renderConverge({ spec: thisMachine(), ...files });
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
      expect(script).not.toContain(word);
  });

  it("sets no kernel setting and writes no firewall", () => {
    expect(script).not.toMatch(/\bsysctl\b/);
    expect(script).not.toContain("/etc/sysctl.d");
    expect(script).not.toMatch(/\b(ufw|nft|iptables)\b/);
  });

  it("prunes only the engine's own images", () => {
    const prunes = script
      .split("\n")
      .filter((l) => /docker (image|system) prune/.test(l));
    expect(prunes.length).toBeGreaterThan(0);
    for (const line of prunes)
      expect(line).toContain(`--filter "label=${ENGINE_IMAGE_LABEL}"`);
    expect(script).not.toMatch(
      /docker (system|volume|container|network) prune/,
    );
  });

  it("checks the container engine, refuses user-id remapping, and keeps its files in the host's folder", () => {
    expect(script).toContain("if ! docker version >/dev/null 2>&1; then");
    expect(script).toContain('if [ "$USERNS_NOW" != off ]; then');
    expect(script).toMatch(/^DIR='\/.+\/hq\/hosts\/local'$/m);
    expect(script).not.toContain("/opt/factory");
    expect(script).toContain('df -Pm "$DIR"');
  });

  it("starts no Traefik and makes no network: those are resources of the host's stack", () => {
    // runtime/compose/host.ts declares them (test/runtime-compose-program.test.ts).
    expect(script).not.toMatch(/docker compose\b.*\bup\b/);
    expect(script).not.toContain("docker network create");
    expect(script).not.toContain("traefik.yml");
  });

  it("publishes nothing at all: Traefik's one port is on the loopback, in the host's stack", () => {
    expect(full).not.toMatch(/^\s*- "?(?:[\d.]+:)?\d+:\d+/m);
    expect(full).not.toMatch(/\s-p\s+\d/);
  });

  it("leaves a pod nothing to publish: Traefik is its one way in, on every host", () => {
    // The pod compose has no `ports:` key on any host (the pod model has no published port and the
    // compose renderer writes none), so on a
    // host that is this machine the loopback Traefik of the host's stack is the only listener the engine opens.
    const golden = path.join(__dirname, "fixtures", "golden");
    for (const f of fs
      .readdirSync(golden)
      .filter((n) => n.endsWith(".compose.yml")))
      expect(fs.readFileSync(path.join(golden, f), "utf8")).not.toMatch(
        /^\s*ports:/m,
      );
    for (const f of [
      ["pod", "model.ts"],
      ["pod", "build.ts"],
      ["runtime", "compose", "render.ts"],
    ])
      expect(
        fs.readFileSync(path.join(__dirname, "..", "src", ...f), "utf8"),
      ).not.toMatch(/\bports:\s*\[/);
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
      secrets: { provider: "orchestrator" },
      state: { provider: "orchestrator", orchestrator: { backend: "file" } },
    });
    expect(r.error?.issues.map((i) => i.path.join("."))).toEqual([
      "transport.local.port",
    ]);
  });

  it("is a valid shell script", () => {
    const r = spawnSync("bash", ["-n"], { input: full, encoding: "utf8" });
    expect(r.stderr).toBe("");
    expect(r.status).toBe(0);
  });

  it("refuses a Sysbox install", () => {
    expect(() =>
      renderConverge({ spec: thisMachine(), ...files, sysbox: true }),
    ).toThrow(/installs nothing on a machine it does not own/);
  });

  it("names Podman as the reason when the engine is Podman: sysbox is Docker's", () => {
    expect(() =>
      renderConverge({
        spec: { ...thisMachine(), containerEngine: "podman" },
        ...files,
        sysbox: true,
      }),
    ).toThrow(/`--sysbox`: sysbox is not available under Podman/);
  });
});
