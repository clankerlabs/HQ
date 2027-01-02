// The container images the engine pins, against the Go vulnerability database.
//
// `pnpm audit` reads lockfiles, so an image named in the engine's sources is one it never sees: Traefik stayed
// on a release with dozens of published advisories and every check was green. Most of these images are one Go
// program each, whose releases are the versions of its module, so the database Go publishes answers for
// them with no account and no scanner.
//
// Every `*_IMAGE` constant of the engine has a row in PROGRAMS: the module it is a release of, or, for an image
// the database does not cover, why not. An image without a row fails the audit, so a new pin is a decision.
// It covers the program itself, not the operating system packages beside it in the image.
import * as fs from "node:fs";
import * as path from "node:path";

const DATABASE = "https://storage.googleapis.com/go-vulndb";
const SOURCES = "packages/orchestrator/src";

/** Image name -> `{ module }`, or `{ unread }` with the reason no advisory is looked up. */
export const PROGRAMS: Record<
  string,
  { module: string; unread?: never } | { module?: never; unread: string }
> = {
  traefik: { module: "github.com/traefik/traefik/v3" },
  "cloudflare/cloudflared": { module: "github.com/cloudflare/cloudflared" },
  caddy: { module: "github.com/caddyserver/caddy/v2" },
  "ghcr.io/tailscale/tailscale": { module: "tailscale.com" },
  "ghcr.io/sigstore/cosign/cosign": {
    module: "github.com/sigstore/cosign/v3",
  },
  "ghcr.io/versity/versitygw": { module: "github.com/versity/versitygw" },
  "ironsh/iron-proxy": { module: "github.com/ironsh/iron-proxy" },
  redis: { unread: "not a Go program" },
  "hiett/serverless-redis-http": { unread: "not a Go program" },
  "public.ecr.aws/aws-cli/aws-cli": { unread: "not a Go program" },
  "ducktors/turborepo-remote-cache": { unread: "not a Go program" },
  "ghcr.io/usefulsoftwareco/executor-selfhost": { unread: "not a Go program" },
};

function* typescriptFiles(dir: string): Generator<string> {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const at = path.join(dir, e.name);
    if (e.isDirectory()) yield* typescriptFiles(at);
    else if (e.name.endsWith(".ts")) yield at;
  }
}

/** The images named by the `*_IMAGE` constants of one source text: `{ name, version }`, version empty without a tag. A shell's `X_IMAGE="$…"` is not one. */
export function imagesIn(text: string) {
  return [...text.matchAll(/\b[A-Z0-9_]*IMAGE\s*=\s*"([^"\s$]+)"/g)].map(
    (m) => {
      const ref = m[1]!.split("@")[0]!;
      const colon = ref.lastIndexOf(":");
      return colon > ref.lastIndexOf("/")
        ? { name: ref.slice(0, colon), version: ref.slice(colon + 1) }
        : { name: ref, version: "" };
    },
  );
}

/** Every image the engine's sources pin. */
export function pinnedImages(root: string) {
  return [...typescriptFiles(path.join(root, SOURCES))].flatMap((file) =>
    imagesIn(fs.readFileSync(file, "utf8")),
  );
}

/** Semantic version order, prereleases included (`3.7.0-rc.2` is before `3.7.0`). */
export function compareVersions(a: string, b: string) {
  const parse = (v: string) => {
    const [core = "", ...pre] = v.replace(/^v/, "").split("+")[0]!.split("-");
    return { core: core.split(".").map(Number), pre: pre.join("-") };
  };
  const x = parse(a);
  const y = parse(b);
  for (let i = 0; i < 3; i++) {
    const d = (x.core[i] ?? 0) - (y.core[i] ?? 0);
    if (d) return Math.sign(d);
  }
  if (x.pre === y.pre) return 0;
  if (!x.pre) return 1;
  if (!y.pre) return -1;
  const p = x.pre.split(".");
  const q = y.pre.split(".");
  for (let i = 0; i < Math.max(p.length, q.length); i++) {
    const [s, t] = [p[i], q[i]];
    if (s === t) continue;
    if (s === undefined) return -1;
    if (t === undefined) return 1;
    const [m, n] = [/^\d+$/.test(s), /^\d+$/.test(t)];
    if (m && n) return Math.sign(Number(s) - Number(t));
    if (m !== n) return m ? -1 : 1;
    return s < t ? -1 : 1;
  }
  return 0;
}

type VersionRange = { events: { introduced?: string; fixed?: string }[] };
/** One entry of the database, as far as the audit reads it. */
type DatabaseEntry = {
  id: string;
  aliases?: string[];
  summary?: string;
  withdrawn?: string;
  affected?: {
    package?: { name: string };
    ranges?: VersionRange[];
    ecosystem_specific?: { custom_ranges?: VersionRange[] };
  }[];
};

/**
 * The advisory of one database entry that covers `version` of `module`, as the audit's rows, or null.
 *
 * A range the database could not write in Go's version order has no `fixed` there, and the publisher's own
 * range beside it in `custom_ranges`; that one is read only then, because it can also lack a `fixed` that
 * the first one has.
 */
export function advisoryFor(
  entry: DatabaseEntry,
  module: string,
  version: string,
) {
  if (entry.withdrawn) return null;
  for (const affected of entry.affected ?? []) {
    if (affected.package?.name !== module) continue;
    const ranges = affected.ranges ?? [];
    const custom = affected.ecosystem_specific?.custom_ranges ?? [];
    const fixed = ranges.some((r) => r.events.some((e) => e.fixed));
    for (const range of fixed || !custom.length ? ranges : custom) {
      let covered = false;
      let introduced = "0";
      for (const event of range.events) {
        if (event.introduced !== undefined) {
          introduced = event.introduced;
          if (introduced === "0" || compareVersions(introduced, version) <= 0)
            covered = true;
        } else if (event.fixed !== undefined) {
          if (compareVersions(event.fixed, version) <= 0) covered = false;
          else if (covered) return row(entry, module, introduced, event.fixed);
        }
      }
      if (covered) return row(entry, module, introduced, "");
    }
  }
  return null;
}

const row = (
  entry: DatabaseEntry,
  module: string,
  introduced: string,
  fixed: string,
) => ({
  id: entry.aliases?.find((a) => a.startsWith("GHSA-")) ?? entry.id,
  // The database states no severity, and an audit that guessed one would hide what it guessed low.
  severity: "critical",
  package: module,
  vulnerable: `>=${introduced}${fixed ? ` <${fixed}` : ""}`,
  patched: fixed || "no release",
  path: entry.summary ?? "",
});

const answer = async (file: string): Promise<unknown> => {
  const res = await fetch(`${DATABASE}/${file}`, {
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) throw new Error(`${DATABASE}/${file} answered ${res.status}`);
  return res.json();
};

/** One module of the database's index, with the ids of its advisories. */
type IndexedModule = { path: string; vulns: { id: string }[] };

/**
 * The advisories of the pinned images: `{ rows, read, unread }`, or `{ error }` when the database cannot be
 * asked. `ask(file)` reads one file of the database.
 */
export async function auditImages(
  images: { name: string; version: string }[],
  ask: (file: string) => Promise<unknown> = answer,
) {
  const unknown = images.filter((i) => !Object.hasOwn(PROGRAMS, i.name));
  if (unknown.length)
    return {
      invalid: unknown.map(
        (i) =>
          `${i.name} has no row in PROGRAMS (scripts/audit-images.ts): name its Go module, or why it has none`,
      ),
    };
  const read = images.filter((i) => PROGRAMS[i.name]!.module);
  const unread = images.filter((i) => !PROGRAMS[i.name]!.module);
  try {
    const index = new Map(
      ((await ask("index/modules.json")) as IndexedModule[]).map((m) => [
        m.path,
        m.vulns,
      ]),
    );
    const rows = await Promise.all(
      read.flatMap(({ name, version }) => {
        const module = PROGRAMS[name]!.module!;
        return (index.get(module) ?? []).map(async ({ id }) =>
          advisoryFor(
            (await ask(`ID/${id}.json`)) as DatabaseEntry,
            module,
            version,
          ),
        );
      }),
    );
    return { rows: rows.filter((r) => r !== null), read, unread };
  } catch (e) {
    const { cause, message } = e as Error & { cause?: Error };
    return { error: cause?.message ?? message };
  }
}
