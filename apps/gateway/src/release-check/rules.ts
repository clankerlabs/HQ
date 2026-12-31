// What the release check goes by, with no request in it: which versions a project is on, which releases count, and
// what is worth saying about one. test/release-check.test.mjs reads this file as it is.

export type Version = [number, number, number];
export type Use = { key: string; version: string; runs: boolean };
export type Release = {
  tag: string;
  name: string;
  body: string;
  url: string;
  at: number;
};

/** A release waits this long before it is suggested: a bad one is usually withdrawn within days. A security fix does not wait. */
const SETTLES_MS = 3 * 24 * 60 * 60_000;
const LINES = 6;
const LINE_MAX = 180;

export function versionOf(text: string): Version | null {
  const m = /^v?(\d+)\.(\d+)(?:\.(\d+))?$/.exec(text.trim());
  return m ? [Number(m[1]), Number(m[2]), Number(m[3] ?? 0)] : null;
}
export const compare = (a: Version, b: Version) =>
  a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
const said = (v: Version) => v.join(".");

/** The first full version in a range (`^1.2.3`, `>=1.2 <2`), for a project with no lockfile to say what it really runs. */
const lowestOf = (range: string) =>
  /^[\^~>=v\s]*(\d+\.\d+\.\d+)(?![\w.-])/.exec(range)?.[1] ?? null;

// ---- which files say what a project is built on ---------------------------------------------------

const ASIDE =
  /(^|\/)(node_modules|vendor|test|tests|__tests__|fixtures?|examples?|templates?|dist|build)\//i;
const LOCKS = ["pnpm-lock.yaml", "package-lock.json", "yarn.lock", "bun.lock"];
const MANIFEST = /(^|\/)package\.json$/;
const IMAGES =
  /(^|\/)((?:[\w.-]+\.)?Dockerfile(?:\.[\w.-]+)?|(?:docker-)?compose[\w.-]*\.ya?ml)$/i;
const depth = (path: string) => path.split("/").length;

/** The files worth reading, nearest to the top first: at most `most`, and the locks that go with the manifests. */
export function filesToRead(paths: string[], most = 30): string[] {
  const own = paths
    .filter((p) => !ASIDE.test(p))
    .sort((a, b) => depth(a) - depth(b) || a.localeCompare(b));
  const some = own
    .filter((p) => MANIFEST.test(p) || IMAGES.test(p))
    .slice(0, most);
  const folders = new Set(
    some
      .filter((p) => MANIFEST.test(p))
      .map((p) => p.slice(0, -"package.json".length)),
  );
  return [
    ...some,
    ...own.filter((p) =>
      LOCKS.some((l) => p.endsWith(l) && folders.has(p.slice(0, -l.length))),
    ),
  ];
}

const escaped = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** What a lockfile says is installed of `name` for the manifest in `folder`; null when it does not say. */
export function locked(
  path: string,
  text: string,
  folder: string,
  name: string,
  range: string,
): string | null {
  const n = escaped(name);
  const at = path.slice(0, path.lastIndexOf("/") + 1);
  const inside = folder.slice(at.length).replace(/\/$/, "");
  if (path.endsWith("package-lock.json")) {
    let packages: Record<string, { version?: string }> = {};
    try {
      packages = JSON.parse(text).packages ?? {};
    } catch {
      return null;
    }
    return (
      (inside && packages[`${inside}/node_modules/${name}`]?.version) ||
      packages[`node_modules/${name}`]?.version ||
      null
    );
  }
  if (path.endsWith("pnpm-lock.yaml")) {
    const importers =
      text.slice(text.search(/^importers:/m)).split(/^\S/m)[1] ?? "";
    const own =
      importers
        .split(/^ {2}(?=\S)/m)
        .find(
          (b) =>
            b.startsWith(`${inside || "."}:`) || b.startsWith(`'${inside}':`),
        ) ?? "";
    return (
      new RegExp(
        `^ {6}'?${n}'?:\\n {8}specifier: .*\\n {8}version: '?(\\d+\\.\\d+\\.\\d+)(?![\\w.-])`,
        "m",
      ).exec(own)?.[1] ?? null
    );
  }
  if (path.endsWith("bun.lock"))
    return (
      new RegExp(`^\\s*"${n}": \\["${n}@(\\d+\\.\\d+\\.\\d+)"`, "m").exec(
        text,
      )?.[1] ?? null
    );
  return (
    new RegExp(
      `^"?(?:[^\\n]*, )?"?${n}@(?:npm:)?${escaped(range)}"?[^\\n]*:\\n\\s+version:? "?(\\d+\\.\\d+\\.\\d+)`,
      "m",
    ).exec(text)?.[1] ?? null
  );
}

/** The images a Dockerfile or a compose file names with a version. */
export function imagesOf(text: string): Use[] {
  const out: Use[] = [];
  for (const m of text.matchAll(
    /^\s*(?:FROM\s+(?:--platform=\S+\s+)?|image:\s*)["']?([a-z0-9][\w./-]*):([\w.-]+)/gim,
  )) {
    const name = m[1]!
      .replace(/^(docker\.io|index\.docker\.io)\//, "")
      .replace(/^library\//, "");
    const version = versionOf(
      m[2]!.replace(
        /-(alpine|slim|debian|bookworm|trixie|distroless|scratch)[\w.-]*$/,
        "",
      ),
    );
    // `node:22` moves by itself: there is no version to take.
    if (version)
      out.push({ key: `image:${name}`, version: said(version), runs: true });
  }
  return out;
}

/** What one project is built on, from its files: the packages its manifests need to run, and its images. */
export function usesOf(files: Map<string, string>): Use[] {
  const out: Use[] = [];
  const locks = [...files.keys()]
    .filter((p) => LOCKS.some((l) => p.endsWith(l)))
    .sort((a, b) => depth(b) - depth(a));
  for (const [path, text] of files) {
    if (IMAGES.test(path)) out.push(...imagesOf(text));
    if (!MANIFEST.test(path)) continue;
    const folder = path.slice(0, -"package.json".length);
    let needs: unknown;
    try {
      needs = JSON.parse(text).dependencies;
    } catch {
      continue;
    }
    for (const [name, range] of Object.entries(
      needs && typeof needs === "object" ? needs : {},
    )) {
      if (
        typeof range !== "string" ||
        /^(workspace|link|file|portal|git|https?|npm):|\//.test(range)
      )
        continue;
      const near = locks.filter((l) =>
        folder.startsWith(l.slice(0, l.lastIndexOf("/") + 1)),
      );
      const real = near
        .map((l) => locked(l, files.get(l)!, folder, name, range))
        .find(Boolean);
      const version = real ?? lowestOf(range);
      if (version)
        out.push({
          key: `npm:${name}`,
          version,
          runs: !!real || /^[=v]?\d/.test(range),
        });
    }
  }
  return out;
}

// ---- which release is worth taking ------------------------------------------------------------------

/** Images whose project at GitHub is not `<owner>/<name>` of the image. */
const PROJECTS: Record<string, string> = {
  traefik: "traefik/traefik",
  caddy: "caddyserver/caddy",
  redis: "redis/redis",
  valkey: "valkey-io/valkey",
  "valkey/valkey": "valkey-io/valkey",
  nats: "nats-io/nats-server",
  vault: "hashicorp/vault",
  consul: "hashicorp/consul",
  influxdb: "influxdata/influxdb",
  telegraf: "influxdata/telegraf",
  "prom/prometheus": "prometheus/prometheus",
  "prom/alertmanager": "prometheus/alertmanager",
  "prom/node-exporter": "prometheus/node_exporter",
  "otel/opentelemetry-collector":
    "open-telemetry/opentelemetry-collector-releases",
};
const REPO = /^[A-Za-z0-9][\w.-]*\/[\w.-]+$/;

/** The project at GitHub an image is probably released from. Its releases have to name the version in use, or it is not. */
export function projectOf(image: string): string | null {
  const name = image.replace(/^(ghcr\.io|quay\.io)\//, "");
  const own = Object.hasOwn(PROJECTS, name) ? PROJECTS[name]! : name;
  return REPO.test(own) ? own : null;
}

/** The project at GitHub a package says it comes from. */
export function repositoryOf(repository: unknown): string | null {
  const url =
    typeof repository === "string"
      ? repository
      : (repository as { url?: unknown } | null)?.url;
  const m =
    typeof url === "string"
      ? /^(?:github:|(?:git\+)?(?:https?|ssh|git):\/\/(?:git@)?github\.com\/|git@github\.com:)?([\w.-]+\/[\w.-]+?)(?:\.git)?(?:[/#].*)?$/.exec(
          url,
        )
      : null;
  return m && REPO.test(m[1]!) ? m[1]! : null;
}

/** The version a tag releases of `name`: `v1.2.3`, `1.2.3`, or `<name>@1.2.3` where one project releases several packages. */
export function releasedBy(tag: string, name: string): Version | null {
  const short = name.slice(name.lastIndexOf("/") + 1);
  for (const before of [`${name}@`, `${short}@`, `${short}-v`, `${short}/v`])
    if (tag.startsWith(before)) return versionOf(tag.slice(before.length));
  return versionOf(tag);
}

/**
 * The newest release of `name` after `from` that adds something, and those on the way to it; null when there is none.
 * A fix of a fix (1.2.3 to 1.2.4) is not suggested by itself.
 */
export function worthTaking(
  releases: Release[],
  name: string,
  from: string,
  now: number,
): { version: string; url: string; on: Release[] } | null {
  const now_ = versionOf(from);
  if (!now_) return null;
  const known = releases.flatMap((r) => {
    const v = releasedBy(r.tag, name);
    return v ? [{ v, r }] : [];
  });
  const newer = known
    .filter(({ v, r }) => compare(v, now_) > 0 && now - r.at >= SETTLES_MS)
    .sort((a, b) => compare(b.v, a.v));
  const best = newer[0];
  if (!best || (best.v[0] === now_[0] && best.v[1] === now_[1])) return null;
  return {
    version: said(best.v),
    url: best.r.url,
    on: newer.map(({ r }) => r),
  };
}

/** Is `version` in a range as advisories write it (`>= 3.0.0, < 3.6.1`, `<= 2.1`)? One that cannot be read is no. */
export function affected(range: string, version: string): boolean {
  const v = versionOf(version);
  const parts = range
    .split(",")
    .map((p) => /^(<=|>=|<|>|=)?\s*v?([\d.]+)$/.exec(p.trim()));
  if (!v || !range.trim() || parts.some((p) => !p)) return false;
  return parts.every((p) => {
    const limit = versionOf(/^\d+$/.test(p![2]!) ? `${p![2]}.0` : p![2]!);
    if (!limit) return false;
    const c = compare(v, limit);
    return { "<": c < 0, "<=": c <= 0, ">": c > 0, ">=": c >= 0, "=": c === 0 }[
      p![1] ?? "="
    ];
  });
}

/** The first of the fixed versions after `from`, the same major where there is one. */
export function fixedIn(patched: string[], from: string): string | null {
  const now = versionOf(from);
  if (!now) return null;
  const after = patched
    .map((p) => versionOf(p.replace(/^[>=\s]+/, "")))
    .filter((v) => v !== null && compare(v, now) > 0)
    .map((v) => v!)
    .sort(compare);
  const v = after.find((x) => x[0] === now[0]) ?? after[0];
  return v ? said(v) : null;
}

export const newest = (versions: string[]) =>
  versions.reduce((a, b) =>
    compare(versionOf(a)!, versionOf(b)!) >= 0 ? a : b,
  );
export const oldest = (versions: string[]) =>
  versions.reduce((a, b) =>
    compare(versionOf(a)!, versionOf(b)!) <= 0 ? a : b,
  );

// ---- what a release says ----------------------------------------------------------------------------

const ADDS = /feature|added|new|minor|enhancement|highlight|what'?s changed/i;
const DULL =
  /^(chore|docs?|test|tests|ci|build|style|refactor|deps|bump|update dependenc|updated dependenc)\b|\bbump(s|ed)?\b.*\bfrom\b|dependabot|renovate/i;

const line = (s: string) =>
  s
    .replace(/`([^`]*)`/g, (_, code: string) => code.replace(/[<>]/g, ""))
    .replace(/<[^>]+>/g, "")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\s*\(#\d+ by @[\w-]+\)/g, "")
    .replace(/\s+by\s+@?[\w[\]-]+\s+in\s+\S+$/i, "")
    .replace(/https?:\/\/\S+/g, "")
    .replace(/[*_`]+/g, "")
    .replace(/\(?#\d+\)?|\(?\b[0-9a-f]{7,40}\b\)?:?/g, "")
    .replace(/^(Thanks\s+)?@[\w-]+!?\s*[-:]?\s*/i, "")
    .replace(/^\[([\w ./-]{1,30})\]:?\s*/, "$1: ")
    .replace(/^(feat|feature|perf)(\([^)]*\))?!?:\s*/i, "")
    .replace(/\s+/g, " ")
    .replace(/[\s,;(-]+$/, "")
    .trim();

/** What the releases add, a few lines of their own: those under a heading that says so first. */
export function highlights(bodies: string[]): string[] {
  const first: string[] = [];
  const rest: string[] = [];
  for (const body of bodies) {
    let adds = false;
    let skip = false;
    for (const raw of body.replace(/<!--[\s\S]*?-->/g, "").split(/\r?\n/)) {
      const head = /^\s{0,3}(?:#{1,6}\s+|\*\*)(.+)/.exec(raw);
      if (head && !/^\s*[-*]\s/.test(raw)) {
        adds = ADDS.test(head[1]!);
        skip = /contributor|dependenc|documentation|chore|internal|misc/i.test(
          head[1]!,
        );
        continue;
      }
      const item = /^\s{0,3}[-*+]\s+(.+)/.exec(raw);
      if (!item || skip || DULL.test(item[1]!.replace(/[*_`]/g, "").trim()))
        continue;
      const text = line(item[1]!);
      if (text.length < 12 || !/[a-z]{3}/i.test(text)) continue;
      const short =
        text.length > LINE_MAX
          ? `${text.slice(0, LINE_MAX - 1).trimEnd()}…`
          : text;
      (adds || /^\W*(feat|add|support|new|allow|introduc)/i.test(item[1]!)
        ? first
        : rest
      ).push(short);
    }
  }
  return [...new Set([...first, ...rest])].slice(0, LINES);
}
