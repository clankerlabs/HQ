/**
 * No file outside `providers/` branches on WHICH compute vendor a host uses.
 * What the engine needs from "where the VM comes from" is the `ComputeProvider`
 * interface (`packages/orchestrator/src/providers/compute/index.ts`); a vendor's name
 * in a conditional anywhere else is a hole in that seam, and the day a second
 * cloud arrives it is the line that silently treats it as the first.
 *
 * The same holds for the STATE home (a bucket in one vendor's account, or a
 * folder): `StateBackend.home` (`providers/state/types.ts`, chosen by
 * `stateFor` in `infra/state.ts`) is the only place a verb learns it.
 *
 * And the INGRESS (how web traffic reaches the host): `IngressProvider`
 * (`providers/ingress/index.ts`) is asked, `ingress.provider` is never compared
 * with a way in outside the seam.
 *
 * And the DNS (where the host's names are written): `DnsProvider`
 * (`providers/dns/index.ts`: cloudflare, manual).
 *
 * And the ACCESS (how machines are reached): `accessProvider` /
 * `usesPrivateNetwork` (`providers/access/index.ts`).
 *
 * And the CREDENTIALS: the variables a provider package reads are stated by
 * its seam and collected in `providers/program-env.ts`; the host engine names
 * none.
 *
 * Scanned: the engine's sources outside `providers/`. Allowed: the schema
 * (it DECLARES the enum and refuses a block that does not fit its provider) and
 * the server-size table (`host-requirements.ts`, data per provider, a named
 * follow-up).
 */
import { describe, it, expect } from "@jest/globals";
import * as fs from "node:fs";
import * as path from "node:path";

const SRC = path.resolve(__dirname, "..", "packages", "orchestrator", "src");

const ALLOWED = new Set([
  "schema/host.ts",
  "schema/host-requirements.ts",
  "schema/refs.ts",
]);

function walk(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) return e.name === "providers" ? [] : walk(full);
    return e.name.endsWith(".ts") ? [full] : [];
  });
}

describe("compute vendors are chosen only inside providers/", () => {
  const files = walk(SRC);

  it("finds its files at all", () => {
    expect(files.length).toBeGreaterThan(40);
    expect(files.some((f) => f.endsWith("host/engine.ts"))).toBe(true);
  });

  it("no conditional compares compute.provider with a vendor name outside the seam", () => {
    const hits: string[] = [];
    for (const f of files) {
      const rel = path.relative(SRC, f).split(path.sep).join("/");
      if (ALLOWED.has(rel)) continue;
      fs.readFileSync(f, "utf8")
        .split("\n")
        .forEach((line, i) => {
          if (
            /compute\.provider\s*[!=]==?\s*["'](hetzner|existing-host)["']/.test(
              line,
            )
          )
            hits.push(`${rel}:${i + 1}  ${line.trim()}`);
        });
    }
    expect(hits).toEqual([]);
  });

  it("no conditional compares ingress.provider with a way in outside the seam", () => {
    const hits: string[] = [];
    for (const f of files) {
      const rel = path.relative(SRC, f).split(path.sep).join("/");
      if (ALLOWED.has(rel)) continue;
      fs.readFileSync(f, "utf8")
        .split("\n")
        .forEach((line, i) => {
          if (
            /ingress\.provider\s*[!=]==?\s*["']cloudflare-tunnel["']/.test(line)
          )
            hits.push(`${rel}:${i + 1}  ${line.trim()}`);
        });
    }
    expect(hits).toEqual([]);
  });

  it("no conditional compares access.provider with a way of reaching machines outside the seam", () => {
    const hits: string[] = [];
    for (const f of files) {
      const rel = path.relative(SRC, f).split(path.sep).join("/");
      if (ALLOWED.has(rel)) continue;
      fs.readFileSync(f, "utf8")
        .split("\n")
        .forEach((line, i) => {
          if (
            /access\.provider\s*[!=]==?\s*["'](tailscale|ssh-direct)["']/.test(
              line,
            )
          )
            hits.push(`${rel}:${i + 1}  ${line.trim()}`);
        });
    }
    expect(hits).toEqual([]);
  });

  it("no provider credential variable is named outside the seams (each seam states its own: providers/program-env.ts)", () => {
    // What a provider package reads from the environment. The files allowed
    // to name one are the binary's own driver code (`infra/`), the setup and
    // import helpers (a table of which stored secret a variable fills), and
    // the pod's object-store sidecar, which speaks the S3 protocol.
    const NAMES =
      /\b(HCLOUD_TOKEN|CLOUDFLARE_API_TOKEN|UPSTASH_EMAIL|UPSTASH_API_KEY|AWS_REGION|AWS_DEFAULT_REGION)\b/;
    const hits: string[] = [];
    for (const f of files) {
      const rel = path.relative(SRC, f).split(path.sep).join("/");
      if (
        rel.startsWith("infra/") ||
        rel.startsWith("setup/") ||
        rel.startsWith("schema/") ||
        rel === "secrets-import.ts" ||
        rel === "init-host.ts" ||
        rel === "container/compose.ts"
      )
        continue;
      fs.readFileSync(f, "utf8")
        .split("\n")
        .forEach((line, i) => {
          if (/^\s*(\*|\/\/|\/\*)/.test(line)) return;
          if (NAMES.test(line)) hits.push(`${rel}:${i + 1}  ${line.trim()}`);
        });
    }
    expect(hits).toEqual([]);
  });

  it("no value import reaches a DNS or ingress vendor's module outside the seam (types, and container/dns.ts's re-export for its callers, are the exceptions)", () => {
    const hits: string[] = [];
    for (const f of files) {
      const rel = path.relative(SRC, f).split(path.sep).join("/");
      if (rel === "container/dns.ts") continue;
      fs.readFileSync(f, "utf8")
        .split("\n")
        .forEach((line, i) => {
          if (
            /^\s*(import|export)\b(?!\s+type\b)[^;]*providers\/(dns\/cloudflare|ingress\/cloudflare-tunnel)/.test(
              line,
            ) ||
            /^\s*}\s*from\s*["'][^"']*providers\/(dns\/cloudflare|ingress\/cloudflare-tunnel)/.test(
              line,
            )
          )
            hits.push(`${rel}:${i + 1}  ${line.trim()}`);
        });
    }
    expect(hits).toEqual([]);
  });

  it("no host verb names the state home: it asks `state.home` (a repository's own environments, infra/repo.ts, still do and are the named exception)", () => {
    const hits: string[] = [];
    for (const f of files) {
      const rel = path.relative(SRC, f).split(path.sep).join("/");
      if (rel === "infra/repo.ts" || rel === "infra/state.ts") continue;
      fs.readFileSync(f, "utf8")
        .split("\n")
        .forEach((line, i) => {
          if (/\bhome:\s*["'](cloudflare|aws|local)["']/.test(line))
            hits.push(`${rel}:${i + 1}  ${line.trim()}`);
        });
    }
    expect(hits).toEqual([]);
  });
});
