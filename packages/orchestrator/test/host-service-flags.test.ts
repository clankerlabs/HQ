import fs from "node:fs";
import path from "node:path";
import yaml from "yaml";
import { cloudflaredConverge } from "../src/providers/ingress/cloudflare-tunnel.js";
import { CLOUDFLARED_FLAGS } from "../src/host/layout.js";

const HOST = path.resolve(__dirname, "..", "host");
const service = (file: string, name: string) =>
  (
    yaml.parse(
      fs.readFileSync(path.join(HOST, file), "utf8").replace(/@@/g, "x"),
    ) as {
      services: Record<string, Record<string, unknown>>;
    }
  ).services[name]!;

/**
 * The host's own containers drop what they do not use (hardening.md, "the
 * host's own services"): Traefik is the one container every pod can reach, the
 * gateway holds every workspace's state, the tunnel client is the only way in.
 */
describe("the host's own services", () => {
  it.each(["docker-compose.traefik.yml", "docker-compose.traefik.direct.yml"])(
    "Traefik (%s) keeps one capability, a read-only root, no privilege gain and ceilings",
    (file) => {
      const t = service(file, "traefik");
      expect(t.cap_drop).toEqual(["ALL"]);
      expect(t.cap_add).toEqual(["NET_BIND_SERVICE"]);
      expect(t.security_opt).toEqual(["no-new-privileges:true"]);
      expect(t.read_only).toBe(true);
      expect(t.pids_limit).toBe(512);
      expect(t.mem_limit).toBe("512m");
      expect(t.memswap_limit).toBe("512m");
    },
  );

  it("the gateway keeps no capability and gains no privilege, with ceilings", () => {
    const g = service("docker-compose.gateway.yml", "gateway");
    expect(g.cap_drop).toEqual(["ALL"]);
    expect(g.cap_add).toBeUndefined();
    expect(g.security_opt).toEqual(["no-new-privileges:true"]);
    expect(g.pids_limit).toBe(1024);
    expect(g.mem_limit).toBe("2g");
  });

  it("the tunnel client runs with the flags, and a host that started without them recreates it", () => {
    for (const f of [
      "--cap-drop ALL",
      "--security-opt no-new-privileges:true",
      "--read-only",
      "--pids-limit",
      "--memory",
    ])
      expect(CLOUDFLARED_FLAGS).toContain(f);
    const s = cloudflaredConverge("tok");
    // The flags reach docker run, and their hash is a label compared before
    // the "up to date" exit.
    expect(s).toContain("$CLOUDFLARED_FLAGS");
    expect(s).toContain('"net.clanker.factory/flags-sha256=$FLAGS_SHA"');
    expect(s).toMatch(/\[ "\$HAVE_FLAGS" = "\$FLAGS_SHA" \]/);
    expect(s).not.toContain(CLOUDFLARED_FLAGS.replace(/'/g, "'\\''") + "x");
  });
});
