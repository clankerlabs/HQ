/**
 * No file outside `providers/` branches on WHICH machine vendor a host uses.
 * What the engine needs from "where the machine comes from" is the
 * `MachineProvider` interface (`packages/orchestrator/src/providers/machine/index.ts`);
 * a vendor's name in a conditional anywhere else is a hole in that seam, and the
 * day a second cloud arrives it is the line that silently treats it as the first.
 *
 * And the RUNTIME (how pods run: compose, in-place): only
 * `src/runtime/` reads `runtime` and compares it with a value; every other file
 * asks the runtime seam.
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
 * Scanned: the engine's sources outside `providers/` (and `runtime/` for the
 * runtime check). Allowed: the schema
 * (it DECLARES the enum and refuses a block that does not fit its provider) and
 * the server-size table (`host-requirements.ts`, data per provider, a named
 * follow-up).
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as fs from "node:fs";
import * as path from "node:path";

const SRC = path.resolve(
  import.meta.dirname,
  "..",
  "packages",
  "orchestrator",
  "src",
);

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

/** Every source file, `providers/` included: the runtime is read in one place only. */
function walkAll(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) return walkAll(full);
    return e.name.endsWith(".ts") ? [full] : [];
  });
}

describe("machine vendors and runtimes are chosen only inside their seams", () => {
  const files = walk(SRC);

  it("finds its files at all", () => {
    assert.ok(files.length > 40);
    assert.equal(
      files.some((f) => f.endsWith("host/stack.ts")),
      true,
    );
  });

  it("no conditional compares machine.provider with a vendor name outside the seam", () => {
    const hits: string[] = [];
    for (const f of files) {
      const rel = path.relative(SRC, f).split(path.sep).join("/");
      if (ALLOWED.has(rel)) continue;
      fs.readFileSync(f, "utf8")
        .split("\n")
        .forEach((line, i) => {
          if (
            /machine\.provider\s*[!=]==?\s*["'](hetzner|aws|existing|kind|exec)["']/.test(
              line,
            )
          )
            hits.push(`${rel}:${i + 1}  ${line.trim()}`);
        });
    }
    assert.deepEqual(hits, []);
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
    assert.deepEqual(hits, []);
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
            /access\.provider\s*[!=]==?\s*["'](tailscale|none)["']/.test(line)
          )
            hits.push(`${rel}:${i + 1}  ${line.trim()}`);
        });
    }
    assert.deepEqual(hits, []);
  });

  it("nothing outside src/runtime/ branches on the runtime (it asks the runtime seam)", () => {
    const RUNTIME =
      /\bruntime\s*[!=]==?|[!=]==?\s*[\w.]*\bruntime\b|switch\s*\([^)]*\bruntime\b/;
    const all = walkAll(SRC);
    assert.equal(
      all.some((f) => f.endsWith("runtime/index.ts")),
      true,
    );
    const hits: string[] = [];
    for (const f of all) {
      const rel = path.relative(SRC, f).split(path.sep).join("/");
      if (rel.startsWith("runtime/") || rel === "schema/host.ts") continue;
      fs.readFileSync(f, "utf8")
        .split("\n")
        .forEach((line, i) => {
          if (/^\s*(\*|\/\/|\/\*)/.test(line)) return;
          if (RUNTIME.test(line)) hits.push(`${rel}:${i + 1}  ${line.trim()}`);
        });
    }
    assert.deepEqual(hits, []);
  });

  it("no provider credential variable is named outside the seams (each seam states its own: providers/program-env.ts)", () => {
    // What a provider package reads from the environment. The files allowed
    // to name one are the binary's own driver code (`infra/`), the setup and
    // import helpers (a table of which stored secret a variable fills), and
    // the pod's object-store sidecar, which speaks the S3 protocol. The static-site
    // publisher (`deploy/`) is a Pages client: the token is what it hands to the upload.
    const NAMES =
      /\b(HCLOUD_TOKEN|CLOUDFLARE_API_TOKEN|UPSTASH_EMAIL|UPSTASH_API_KEY|AWS_REGION|AWS_DEFAULT_REGION)\b/;
    const hits: string[] = [];
    for (const f of files) {
      const rel = path.relative(SRC, f).split(path.sep).join("/");
      if (
        rel.startsWith("infra/") ||
        rel.startsWith("setup/") ||
        rel.startsWith("deploy/") ||
        rel.startsWith("schema/") ||
        rel === "host/secrets-import.ts" ||
        rel === "init/init-host.ts" ||
        rel === "pod/build.ts"
      )
        continue;
      fs.readFileSync(f, "utf8")
        .split("\n")
        .forEach((line, i) => {
          if (/^\s*(\*|\/\/|\/\*)/.test(line)) return;
          if (NAMES.test(line)) hits.push(`${rel}:${i + 1}  ${line.trim()}`);
        });
    }
    assert.deepEqual(hits, []);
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
    assert.deepEqual(hits, []);
  });

  it("no host verb names the state home or backend: it asks `state.home` (a repository's own environments, infra/repo.ts, still do and are the named exception)", () => {
    const hits: string[] = [];
    for (const f of files) {
      const rel = path.relative(SRC, f).split(path.sep).join("/");
      if (rel === "infra/repo.ts" || rel === "infra/state.ts") continue;
      // The schema declares the backends and refuses a block that does not
      // fit one; experimental.ts lists the one that has not run live.
      const declares =
        rel === "schema/host.ts" || rel === "validate/experimental.ts";
      fs.readFileSync(f, "utf8")
        .split("\n")
        .forEach((line, i) => {
          if (
            /\bhome:\s*["'](cloudflare|aws|local)["']/.test(line) ||
            (!declares && /backend\s*[!=]==?\s*["'](file|s3|r2)["']/.test(line))
          )
            hits.push(`${rel}:${i + 1}  ${line.trim()}`);
        });
    }
    assert.deepEqual(hits, []);
  });
});
