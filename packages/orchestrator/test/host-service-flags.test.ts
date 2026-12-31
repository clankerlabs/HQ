import assert from "node:assert/strict";
import { describe, it } from "node:test";
import fs from "node:fs";
import path from "node:path";
import yaml from "yaml";
import { cloudflaredConverge } from "../src/providers/ingress/cloudflare-tunnel.ts";
import { CLOUDFLARED_FLAGS } from "../src/host/layout.ts";

const HOST = path.resolve(import.meta.dirname, "..", "host");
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
  for (const file of [
    "docker-compose.traefik.yml",
    "docker-compose.traefik.direct.yml",
  ])
    it(`Traefik (${file}) keeps one capability, a read-only root, no privilege gain and ceilings`, () => {
      const t = service(file, "traefik");
      assert.deepEqual(t.cap_drop, ["ALL"]);
      assert.deepEqual(t.cap_add, ["NET_BIND_SERVICE"]);
      assert.deepEqual(t.security_opt, ["no-new-privileges:true"]);
      assert.equal(t.read_only, true);
      assert.equal(t.pids_limit, 512);
      assert.equal(t.mem_limit, "512m");
      assert.equal(t.memswap_limit, "512m");
    });

  it("the gateway keeps no capability and gains no privilege, with ceilings", () => {
    const g = service("docker-compose.gateway.yml", "gateway");
    assert.deepEqual(g.cap_drop, ["ALL"]);
    assert.equal(g.cap_add, undefined);
    assert.deepEqual(g.security_opt, ["no-new-privileges:true"]);
    assert.equal(g.pids_limit, 1024);
    assert.equal(g.mem_limit, "2g");
  });

  it("the tunnel client runs with the flags, and a host that started without them recreates it", () => {
    for (const f of [
      "--cap-drop ALL",
      "--security-opt no-new-privileges:true",
      "--read-only",
      "--pids-limit",
      "--memory",
    ])
      assert.ok(CLOUDFLARED_FLAGS.includes(f), CLOUDFLARED_FLAGS);
    const s = cloudflaredConverge("tok");
    // The flags reach docker run, and their hash is a label compared before
    // the "up to date" exit.
    assert.ok(s.includes("$CLOUDFLARED_FLAGS"), s);
    assert.ok(s.includes('"net.clanker.factory/flags-sha256=$FLAGS_SHA"'), s);
    assert.match(s, /\[ "\$HAVE_FLAGS" = "\$FLAGS_SHA" \]/);
    assert.ok(!s.includes(CLOUDFLARED_FLAGS.replace(/'/g, "'\\''") + "x"), s);
  });
});
