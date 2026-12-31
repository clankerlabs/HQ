import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import * as yaml from "yaml";
import { provisionPod } from "../src/container/pod-provision.ts";
import {
  ARCH_PROBE,
  CACHE_LABEL,
  cachePruneScript,
} from "../src/container/cache.ts";
import {
  containerFake,
  defaultPodEntries,
  findScript,
  heredocFile,
  podInputFor,
} from "../test/container/helpers.ts";
import { shellQuote } from "../src/host/shell.ts";
import { memberFile } from "../test/helpers/pod-read.ts";

/**
 * Package-manager cache volumes (schema/cache.ts, container/cache.ts), rendered for a smoke
 * that installs through them:
 *
 *   node scripts/render-cache-smoke.ts <outdir>
 *
 * (`CACHE_SMOKE_CA=<bundle>` when the machine's egress re-signs TLS: the stand-ins trust it.)
 *
 * It runs the engine's own `provisionPod` twice, for alice and for bob, against the test
 * host fakes (no host is reached), with a member `acme/hello` that keeps a pnpm and a uv
 * cache and the contents API answering the lockfiles of `test/fixtures/cache-smoke`. From
 * each provision's script it keeps what the host would run for the caches: the
 * cache volumes' declarations (made here by `docker volume create`, the way the runtime does),
 * the member's cache mounts and the external volumes they name (from the rendered compose), the member's env file and its manifest (`prepare_caches`
 * reads it). The architecture is the one `docker info` reports here, asked with the
 * engine's own probe. The prune is `cachePruneScript`.
 *
 * Around those it writes one compose file per person with two stand-ins for the member,
 * `pnpm` (node) and `uv` (python), each with the clone on a volume of its own pod (as
 * `repo-data` is) and the cache volumes mounted where the engine mounts them. A stand-in
 * runs `prepare_caches` from images/entrypoint.sh as root, then installs as uid 1000 with
 * the env file sourced, the way a lifecycle hook does. `scripts/cache-smoke.sh` runs it.
 *
 * Writes:
 *   <outdir>/<user>/volumes.sh     the volume create lines, from the declarations of that person's provision
 *   <outdir>/<user>/compose.json   the stand-ins, with the engine's cache mounts and volumes
 *   <outdir>/<user>/env            the member's env file, as provisionPod wrote it
 *   <outdir>/<user>/manifest.json  the member's resolved manifest
 *   <outdir>/prune.sh              `container cache prune`'s script
 *   <outdir>/plan.env              the volume names (shell), the same for both people
 */
const USERS = ["alice", "bob"] as const;
const HELLO_SHA = "1".repeat(40);
const FIXTURES = path.resolve(
  import.meta.dirname,
  "..",
  "test",
  "fixtures",
  "cache-smoke",
);
const ENTRYPOINT = path.resolve(
  import.meta.dirname,
  "..",
  "..",
  "..",
  "images",
  "entrypoint.sh",
);
/** The stand-ins: pinned, from the mirror (Docker Hub rate-limits). */
const NODE_IMAGE =
  "mirror.gcr.io/library/node:22-bookworm-slim@sha256:bb1bfa8eeb0ecbb463fc52f1b689d147b73f53cc57ab6cf0d22eb27504e27070";
const PYTHON_IMAGE =
  "mirror.gcr.io/library/python:3.12-slim@sha256:5b5fe805d367f8f5a359ded6ab2652b7f9a206453ee6ee789c0045ba6ec15016";
/** The uv the uv stand-in installs (pip), before anything is timed. */
const UV_VERSION = "0.11.32";

/** The member's file: a pnpm and a uv cache, the default lockfiles. */
function entries() {
  const [, other, notes] = defaultPodEntries();
  return [
    {
      slug: "acme/hello",
      text: memberFile(3000, "web", {}, { cache: { pnpm: {}, uv: {} } }),
      ref: "develop",
      sha: HELLO_SHA,
    },
    other!,
    notes!,
  ];
}

/** A command as compose reads it: `$` is compose's interpolation, so the shell's is `$$`. */
const literal = (script: string) => script.replaceAll("$", "$$$$");

/** What the host would be told for one person's pod. */
async function render(user: string, arch: string) {
  const f = await containerFake({
    user,
    extraRoutes: [
      (c) => {
        const m =
          /^https:\/\/api\.github\.com\/repos\/acme\/hello\/contents\/([^?]+)\?ref=([0-9a-f]{40})$/.exec(
            c.url,
          );
        if (!m) return undefined;
        const file = path.join(FIXTURES, decodeURIComponent(m[1]!));
        if (m[2] !== HELLO_SHA || !fs.existsSync(file))
          return { status: 404, body: { message: "Not Found" } };
        return { body: fs.readFileSync(file, "utf8") };
      },
    ],
    sshHook: (script) => (script === ARCH_PROBE ? `${arch}\n` : undefined),
  });
  await provisionPod(podInputFor(f, { entries: entries(), user }), f.deps);
  const script = findScript(f, "pod-selected=");
  const root = `/opt/factory/containers/dev-${user}`;
  const compose = yaml.parse(
    heredocFile(script, `${root}/docker-compose.dev-${user}.yml.tmp`),
  ) as {
    services: Record<string, { volumes?: string[] }>;
    volumes: Record<string, { name?: string; labels?: Record<string, string> }>;
  };
  const mounts = (compose.services.hello!.volumes ?? []).filter(
    (v) => v.endsWith(":/var/cache/hq/pnpm") || v.endsWith(":/var/cache/hq/uv"),
  );
  const volumes = Object.fromEntries(
    mounts.map((m) => {
      const key = m.split(":")[0]!;
      return [key, compose.volumes[key]!];
    }),
  );
  const byPath = (p: string) =>
    volumes[mounts.find((m) => m.endsWith(`:${p}`))!.split(":")[0]!]!.name!;
  return {
    // The runtime declares a cache volume (name and labels, no script): on a host with a
    // declared runtime the stage makes it, on a server compose does when it is absent. Here the
    // smoke makes each one the way either would, from the declaration, and the stand-ins' own
    // compose names them external: alice's `down -v` must leave what bob's pod then mounts.
    create: Object.values(volumes)
      .map(
        (v) =>
          `docker volume create ${Object.entries(v.labels ?? {})
            .map(([k, val]) => `--label ${shellQuote(`${k}=${val}`)}`)
            .join(" ")} ${shellQuote(v.name!)} >/dev/null`,
      )
      .join("\n"),
    mounts,
    volumes: Object.fromEntries(
      Object.entries(volumes).map(([k, v]) => [
        k,
        { name: v.name!, external: true },
      ]),
    ),
    pnpmVolume: byPath("/var/cache/hq/pnpm"),
    uvVolume: byPath("/var/cache/hq/uv"),
    env: heredocFile(script, `${root}/hello/env.tmp`),
    manifest: heredocFile(script, `${root}/hello/manifest.json.tmp`),
  };
}

/**
 * The stand-in's command: `prepare_caches` as root (jq read by the image's own interpreter:
 * neither image has jq, and the function asks it for the paths only), the clone copied onto
 * the pod's own volume, then the install as uid 1000 with the env file sourced. `INSTALL`
 * is timed alone; its output and the seconds it took go to /out.
 */
function standIn(o: {
  user: string;
  jq: string;
  setup: string;
  warm: string;
  install: string;
}): string {
  return `set -euo pipefail
${o.setup}
jq() { ${o.jq}; }
export FACTORY_ENTRYPOINT_SOURCED=1 FACTORY_MANIFEST=/hq/manifest.json
. /hq/entrypoint.sh
set -euo pipefail
CFG_REPO_USER=${o.user} prepare_caches
cp -a /fixture/. /work/ && chown -R 1000:1000 /work
runuser -u ${o.user} -- bash -c '
set -euo pipefail
export HOME=/tmp/home; mkdir -p "$HOME"
set -a; . /hq/env; set +a
cd /work
${o.warm}
start=$(date +%s%N)
set +e
${o.install} </dev/null >/out/$OUT.log 2>&1
rc=$?
set -e
end=$(date +%s%N)
echo "$(( (end - start) / 1000000 ))" > /out/$OUT.ms
cat /out/$OUT.log
exit $rc
'`;
}

async function main(): Promise<void> {
  const out = process.argv[2];
  if (!out) throw new Error("usage: render-cache-smoke.ts <outdir>");
  const arch = execFileSync("bash", ["-c", ARCH_PROBE], { encoding: "utf8" });
  fs.mkdirSync(out, { recursive: true });
  // A machine whose egress re-signs TLS (a corporate or sandbox proxy) names its CA bundle.
  const ca = process.env.CACHE_SMOKE_CA
    ? path.resolve(process.env.CACHE_SMOKE_CA)
    : undefined;
  const caEnv = ca
    ? {
        NODE_EXTRA_CA_CERTS: "/hq/ca.pem",
        SSL_CERT_FILE: "/hq/ca.pem",
        PIP_CERT: "/hq/ca.pem",
      }
    : {};
  const rendered: Awaited<ReturnType<typeof render>>[] = [];
  for (const user of USERS) {
    const r = await render(user, arch);
    rendered.push(r);
    const dir = path.join(out, user);
    fs.mkdirSync(path.join(dir, "out"), { recursive: true });
    fs.chmodSync(path.join(dir, "out"), 0o777);
    fs.writeFileSync(path.join(dir, "volumes.sh"), `set -eu\n${r.create}\n`);
    fs.writeFileSync(path.join(dir, "env"), r.env);
    fs.writeFileSync(path.join(dir, "manifest.json"), r.manifest);
    const common = (fixture: string) => ({
      network_mode: "host",
      entrypoint: ["bash", "-c"],
      volumes: [
        ...r.mounts,
        "clone:/work",
        `${FIXTURES}/${fixture}:/fixture/${fixture}:ro`,
        `${ENTRYPOINT}:/hq/entrypoint.sh:ro`,
        "./env:/hq/env:ro",
        "./manifest.json:/hq/manifest.json:ro",
        "./out:/out",
        ...(ca ? [`${ca}:/hq/ca.pem:ro`] : []),
      ],
    });
    const node = common("package.json");
    node.volumes.splice(
      3,
      0,
      `${FIXTURES}/pnpm-lock.yaml:/fixture/pnpm-lock.yaml:ro`,
    );
    const py = common("pyproject.toml");
    py.volumes.splice(3, 0, `${FIXTURES}/uv.lock:/fixture/uv.lock:ro`);
    const nodeJq = `node -e 'for (const c of JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).cache ?? []) console.log(c.path)' "$3"`;
    const pyJq = `python3 -c 'import json,sys; [print(c["path"]) for c in json.load(open(sys.argv[1])).get("cache", [])]' "$3"`;
    const doc = {
      services: {
        pnpm: {
          image: NODE_IMAGE,
          ...node,
          environment: { OUT: "pnpm", ...caEnv },
          command: [
            literal(
              standIn({
                user: "node",
                jq: nodeJq,
                setup: ":",
                warm: "export COREPACK_ENABLE_DOWNLOAD_PROMPT=0; corepack pnpm --version >/dev/null",
                install:
                  "corepack pnpm install --frozen-lockfile --reporter=append-only",
              }),
            ),
          ],
        },
        uv: {
          image: PYTHON_IMAGE,
          ...py,
          environment: { OUT: "uv", UV_PYTHON_DOWNLOADS: "never", ...caEnv },
          command: [
            literal(
              standIn({
                user: "developer",
                jq: pyJq,
                setup: `pip install --quiet --disable-pip-version-check --root-user-action=ignore uv==${UV_VERSION}\nuseradd -u 1000 -m developer`,
                warm: ":",
                install: "uv sync --frozen",
              }),
            ),
          ],
        },
      },
      volumes: { clone: {}, ...r.volumes },
    };
    fs.writeFileSync(
      path.join(dir, "compose.json"),
      `${JSON.stringify(doc, null, 2)}\n`,
    );
  }
  const [a, b] = rendered;
  if (a!.pnpmVolume !== b!.pnpmVolume || a!.uvVolume !== b!.uvVolume)
    throw new Error(
      `two people's pods at one lockfile were given two volumes: ${a!.pnpmVolume} / ${b!.pnpmVolume}, ${a!.uvVolume} / ${b!.uvVolume}`,
    );
  fs.writeFileSync(path.join(out, "prune.sh"), cachePruneScript());
  fs.writeFileSync(
    path.join(out, "plan.env"),
    `PNPM_VOLUME=${a!.pnpmVolume}\nUV_VOLUME=${a!.uvVolume}\nCACHE_LABEL=${CACHE_LABEL}\n`,
  );
  process.stdout.write(
    `rendered for ${USERS.join(", ")}: ${a!.pnpmVolume}, ${a!.uvVolume}\n`,
  );
}

main().catch((e: unknown) => {
  process.stderr.write(`${e instanceof Error ? e.message : String(e)}\n`);
  process.exit(1);
});
