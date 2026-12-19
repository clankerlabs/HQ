import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as yaml from "yaml";
import { readDevcontainer } from "../../src/devcontainer/read.js";
import {
  ARCH_PROBE,
  CACHE_LABEL,
  cachePruneScript,
  cacheVolumeName,
  parseArch,
  parseCachePrune,
  pruneCacheVolumes,
  renderCachePrune,
} from "../../src/container/cache.js";
import { provision, provisionPod } from "../../src/container/lifecycle.js";
import { buildPodModel } from "../../src/pod/build.js";
import { composeDocument } from "../../src/runtime/compose/render.js";
import { planPod } from "../../src/plan.js";
import { podPaths } from "../../src/container/layout.js";
import { podEgress } from "../../src/container/egress.js";
import { fleetCrossCheck } from "../../src/validate.js";
import type { Route } from "../helpers/fake-fetch.js";
import { acmeHost, memberFile, podRead } from "../helpers/pod-read.js";
import {
  containerFake,
  defaultPodEntries,
  findScript,
  heredocFile,
  podInputFor,
  type FakeOptions,
} from "./helpers.js";

/**
 * CACHE VOLUMES (schema/cache.ts, container/cache.ts): a member names its package managers,
 * the provision reads each lockfile at the commit the pod runs, names a host volume from the
 * repository, the architecture, the manager and the lockfile's content, creates it before the
 * pod starts and mounts it outside the clone; `container cache prune` removes the unused ones.
 */

const LOCK_A = "lockfileVersion: '9.0'\npackages: {}\n";
const LOCK_B = "lockfileVersion: '9.0'\npackages: { left-pad: {} }\n";
const HELLO_SHA = "1".repeat(40);

/** `acme/hello` keeping a pnpm cache (and `extra` more of the block), with `acme/other` beside it. */
function cacheEntries(
  cache: Record<string, unknown> = { pnpm: {} },
  allow?: object,
) {
  const [, other, notes] = defaultPodEntries();
  const hello = memberFile(3000, "web", {}, { cache });
  return [
    {
      slug: "acme/hello",
      text: hello,
      ref: "develop",
      sha: HELLO_SHA,
      ...(allow !== undefined ? { allow } : {}),
    },
    other!,
    notes!,
  ];
}

/** The contents API answering `files` for acme/hello at its sha (anything else: 404). */
function lockfiles(files: Record<string, string>): Route {
  return (c) => {
    const m =
      /^https:\/\/api\.github\.com\/repos\/acme\/hello\/contents\/([^?]+)\?ref=([0-9a-f]{40})$/.exec(
        c.url,
      );
    if (!m) return undefined;
    const text = files[decodeURIComponent(m[1]!)];
    if (m[2] !== HELLO_SHA || text === undefined)
      return { status: 404, body: { message: "Not Found" } };
    return { body: text };
  };
}

async function cacheFake(
  files: Record<string, string>,
  opts: FakeOptions & { arch?: string } = {},
) {
  return containerFake({
    ...opts,
    extraRoutes: [lockfiles(files)],
    sshHook: (script) =>
      script === ARCH_PROBE ? `${opts.arch ?? "x86_64"}\n` : undefined,
  });
}

type Doc = {
  services: Record<string, { volumes?: string[] }>;
  volumes: Record<string, unknown>;
};

const COMPOSE =
  "/opt/factory/containers/dev-alice/docker-compose.dev-alice.yml.tmp";

describe("the `cache` block", () => {
  const read = (cache: unknown, extra: Record<string, unknown> = {}) =>
    readDevcontainer(memberFile(3000, "web", extra, { cache }), {
      label: "t",
      hostRef: "./hosts/acme-hel1.yml",
      repo: { url: "https://github.com/acme/hello" },
    });

  it("resolves to one entry per manager, in the table's order, each mounted under /var/cache/hq", () => {
    const r = read({ uv: { lockfile: "api/uv.lock" }, pnpm: {} });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.manifest.cache).toEqual([
      {
        manager: "pnpm",
        lockfile: "pnpm-lock.yaml",
        path: "/var/cache/hq/pnpm",
      },
      { manager: "uv", lockfile: "api/uv.lock", path: "/var/cache/hq/uv" },
    ]);
    // the last key of the manifest, where the schema declares it
    expect(Object.keys(r.manifest).at(-1)).toBe("cache");
  });

  it("an empty block is no cache, and a file without one has no key at all", () => {
    const none = read({});
    expect(none.ok && "cache" in none.manifest).toBe(false);
    const absent = readDevcontainer(memberFile(3000, "web"), {
      label: "t",
      hostRef: "./hosts/acme-hel1.yml",
    });
    expect(absent.ok && "cache" in absent.manifest).toBe(false);
  });

  it("refuses an unknown manager, a lockfile outside the repository, and a name the cache owns set elsewhere", () => {
    const unknown = read({ yarn: {} });
    expect(unknown.ok).toBe(false);
    const escape = read({ pnpm: { lockfile: "../pnpm-lock.yaml" } });
    expect(escape.ok).toBe(false);
    const clash = read({ uv: {} }, { containerEnv: { UV_CACHE_DIR: "/tmp" } });
    expect(clash.ok).toBe(false);
    if (!clash.ok)
      expect(clash.errors.join("\n")).toMatch(/UV_CACHE_DIR.*already declared/);
    // uv's fixed setting is the cache's too
    const mode = read(
      { uv: {} },
      { containerEnv: { UV_LINK_MODE: "hardlink" } },
    );
    expect(mode.ok).toBe(false);
    if (!mode.ok)
      expect(mode.errors.join("\n")).toMatch(/UV_LINK_MODE.*already declared/);
  });

  it("is a request the fleet entry grants: refused without `allow.cache`, read with it", () => {
    const refused = podRead(cacheEntries({ pnpm: {} }, {}), {
      pod: { default: "acme/other" },
    });
    const hello = refused.repos.find((r) => r.slug === "acme/hello")!;
    const read = hello.devcontainer;
    expect(read.status).toBe("invalid");
    if (read.status !== "invalid") throw new Error("expected a refusal");
    expect(read.errors.join("\n")).toContain("`allow: { cache: true }`");
    const granted = podRead(cacheEntries({ pnpm: {} }, { cache: true }), {
      pod: { default: "acme/other" },
    });
    expect(
      granted.repos.find((r) => r.slug === "acme/hello")!.devcontainer.status,
    ).toBe("resolved");
  });
});

describe("cache volume names", () => {
  const key = {
    slug: "acme/hello",
    manager: "pnpm",
    arch: "amd64" as const,
    lockfile: "pnpm-lock.yaml",
    lockSha256: "a".repeat(64),
  };

  it("read the repository, manager and architecture, and keep every part of the key apart by its hash", () => {
    const name = cacheVolumeName(key);
    expect(name).toMatch(/^hq-cache-hello-pnpm-amd64-[0-9a-f]{16}$/);
    expect(cacheVolumeName({ ...key })).toBe(name);
    for (const other of [
      { slug: "other/hello" },
      { arch: "arm64" as const },
      { manager: "npm" },
      { lockfile: "app/pnpm-lock.yaml" },
      { lockSha256: "b".repeat(64) },
    ])
      expect(cacheVolumeName({ ...key, ...other })).not.toBe(name);
    // a name Docker takes, whatever the repository is called
    expect(cacheVolumeName({ ...key, slug: "acme/My.Repo_Name" })).toMatch(
      /^hq-cache-my-repo-name-pnpm-amd64-/,
    );
  });

  it("the architecture is Docker's, in the image platforms' names; anything else is refused", () => {
    expect(parseArch("x86_64\n")).toBe("amd64");
    expect(parseArch("aarch64")).toBe("arm64");
    expect(() => parseArch("riscv64")).toThrow(/riscv64.*amd64 or arm64/);
    expect(() => parseArch("")).toThrow();
  });
});

describe("the pod model and compose", () => {
  function model(
    caches?: {
      manager: string;
      volume: string;
      path: string;
      labels?: Record<string, string>;
    }[],
  ) {
    const read = podRead(cacheEntries(), { pod: { default: "acme/other" } });
    const spec = acmeHost();
    const pod = planPod(read, "alice", spec);
    const paths = podPaths(spec, pod.project);
    return buildPodModel({
      pod,
      paths,
      netEnvNames: ["FACTORY_USER"],
      members: pod.members.map((m) => {
        const r = read.repos.find((x) => x.slug === m.slug)!;
        if (r.kind !== "container" || r.devcontainer.status !== "resolved")
          throw new Error(`fixture member ${m.slug} did not resolve`);
        return {
          member: m,
          manifest: r.devcontainer.manifest,
          paths: paths.member(m.service),
          reservedNames: ["FACTORY_USER"],
          ...(m.slug === "acme/hello" && caches ? { caches } : {}),
        };
      }),
    });
  }

  it("mounts the host volume at the manager's path, by its own name and with its labels, which compose makes and never owns for good", () => {
    const m = model([
      {
        manager: "pnpm",
        volume: "hq-cache-hello-pnpm-amd64-0123",
        path: "/var/cache/hq/pnpm",
        labels: { [CACHE_LABEL]: "1" },
      },
    ]);
    expect(m.shared).toEqual([
      {
        key: "hello-cache-pnpm",
        name: "hq-cache-hello-pnpm-amd64-0123",
        labels: { [CACHE_LABEL]: "1" },
      },
    ]);
    const hello = m.containers.find((c) => c.name === "hello")!;
    expect(hello.mounts.at(-1)).toEqual({
      source: { volume: "hello-cache-pnpm" },
      target: "/var/cache/hq/pnpm",
    });
    const doc = composeDocument(m) as Doc;
    expect(doc.services.hello!.volumes).toContain(
      "hello-cache-pnpm:/var/cache/hq/pnpm",
    );
    expect(doc.volumes["hello-cache-pnpm"]).toEqual({
      name: "hq-cache-hello-pnpm-amd64-0123",
      labels: { [CACHE_LABEL]: "1" },
    });
    // the pod's own volumes stay compose's to name
    expect(doc.volumes["hello-repo-data"]).toEqual({});
    // and the member that keeps no cache mounts none
    const other = doc.services.other!.volumes!;
    expect(other.some((v) => v.includes("/var/cache/hq"))).toBe(false);
  });

  it("refuses a declared cache it was given no volume for, rather than leave it on the container's layer", () => {
    expect(() => model()).toThrow(
      /pnpm cache at \/var\/cache\/hq\/pnpm.*no volume/,
    );
    expect(() =>
      model([
        { manager: "pnpm", volume: "v", path: "/var/cache/hq/elsewhere" },
      ]),
    ).toThrow(/mounted elsewhere/);
  });
});

describe("an isolated member (`pod.isolated`) never keeps a cache", () => {
  const PROXY_ON = {
    egress: { proxy: { enabled: true, allow: ["registry.example.test"] } },
  };
  const isolatedRead = (cache: Record<string, unknown> | undefined) =>
    podRead(
      [
        {
          slug: "acme/web",
          text: memberFile(3000, "web", {}, { ...PROXY_ON }),
        },
        {
          slug: "acme/lab",
          text: memberFile(
            4321,
            "lab",
            {},
            { ...PROXY_ON, ...(cache ? { cache } : {}) },
          ),
          isolated: true,
          ...(cache ? { allow: { cache: true } } : {}),
        },
      ],
      { pod: { default: "acme/web" } },
    );

  it("the fleet check refuses it, granted or not, and the same member without `cache` passes", () => {
    const warnings: string[] = [];
    const errors = fleetCrossCheck(isolatedRead({ pnpm: {} }), warnings);
    expect(errors).toEqual([
      expect.stringMatching(
        /^acme\/lab: `cache` cannot be kept by an isolated member .* would run in every other pod/,
      ),
    ]);
    expect(fleetCrossCheck(isolatedRead(undefined), [])).toEqual([]);
  });

  it("the pod model refuses it too, whatever volume it was handed", () => {
    const read = isolatedRead({ pnpm: {} });
    const spec = acmeHost();
    const pod = planPod(read, "alice", spec);
    const paths = podPaths(spec, pod.project);
    const members = pod.members.map((m) => {
      const r = read.repos.find((x) => x.slug === m.slug)!;
      if (r.kind !== "container" || r.devcontainer.status !== "resolved")
        throw new Error(`fixture member ${m.slug} did not resolve`);
      return {
        member: m,
        manifest: r.devcontainer.manifest,
        paths: paths.member(m.service),
        reservedNames: ["FACTORY_USER"],
        ...(m.slug === "acme/lab"
          ? {
              caches: [
                {
                  manager: "pnpm",
                  volume: "hq-cache-lab-pnpm-amd64-0123",
                  path: "/var/cache/hq/pnpm",
                },
              ],
            }
          : {}),
      };
    });
    expect(() =>
      buildPodModel({
        pod,
        paths,
        netEnvNames: ["FACTORY_USER"],
        members,
        egress: podEgress(
          pod.project,
          members.map((m) => m.manifest),
          { slot: 7 },
        ),
      }),
    ).toThrow(/member `lab`: `cache` cannot be kept by an isolated member/);
  });
});

describe("provisionPod with a cache", () => {
  it("names the volume from the lockfile at the pod's commit, declares it in the compose file with its labels (no script makes it), mounts it and points pnpm at it", async () => {
    const f = await cacheFake({ "pnpm-lock.yaml": LOCK_A });
    await provisionPod(podInputFor(f, { entries: cacheEntries() }), f.deps);
    // the architecture is asked once, of the host
    expect(f.sshScripts.filter((s) => s.script === ARCH_PROBE)).toHaveLength(1);
    expect(
      f.calls.filter((c) => c.url.includes("/contents/pnpm-lock.yaml")),
    ).toHaveLength(1);
    const script = findScript(f, "pod-selected=");
    const doc = yaml.parse(heredocFile(script, COMPOSE)) as Doc;
    const vol = doc.volumes["hello-cache-pnpm"] as {
      name: string;
      external?: boolean;
      labels: Record<string, string>;
    };
    expect(vol.external).toBeUndefined();
    expect(vol.name).toMatch(/^hq-cache-hello-pnpm-amd64-[0-9a-f]{16}$/);
    // its labels travel with the declaration: compose makes it, when absent, with them
    expect(vol.labels).toMatchObject({
      [CACHE_LABEL]: "1",
      [`${CACHE_LABEL}.repository`]: "acme/hello",
      [`${CACHE_LABEL}.manager`]: "pnpm",
    });
    // and no script of the engine makes a volume
    expect(script).not.toContain("docker volume create");
    // the env file every hook sources points both pnpm generations at the mount
    expect(script).toContain("npm_config_store_dir='/var/cache/hq/pnpm'");
    expect(script).toContain("pnpm_config_store_dir='/var/cache/hq/pnpm'");
    expect(f.logs.join("\n")).toContain(
      `acme/hello keeps pnpm's cache on ${vol.name}`,
    );
  });

  it("a second person's pod of the same repository at the same lockfile mounts the SAME volume; a changed lockfile or another architecture is another", async () => {
    const volumeOf = async (user: string, lock: string, arch = "x86_64") => {
      const f = await cacheFake({ "pnpm-lock.yaml": lock }, { user, arch });
      await provisionPod(
        podInputFor(f, { entries: cacheEntries(), user }),
        f.deps,
      );
      const script = findScript(f, "pod-selected=");
      const compose = heredocFile(
        script,
        `/opt/factory/containers/dev-${user}/docker-compose.dev-${user}.yml.tmp`,
      );
      return (
        (yaml.parse(compose) as Doc).volumes["hello-cache-pnpm"] as {
          name: string;
        }
      ).name;
    };
    const alice = await volumeOf("alice", LOCK_A);
    expect(await volumeOf("bob", LOCK_A)).toBe(alice);
    expect(await volumeOf("bob", LOCK_B)).not.toBe(alice);
    expect(await volumeOf("bob", LOCK_A, "aarch64")).not.toBe(alice);
  });

  it("refuses a commit without the lockfile, naming it, before anything reaches the pod", async () => {
    const f = await cacheFake({});
    await expect(
      provisionPod(podInputFor(f, { entries: cacheEntries() }), f.deps),
    ).rejects.toThrow(
      /acme\/hello@111111111111 has no `pnpm-lock.yaml` \(HTTP 404.*cache\.pnpm\.lockfile/,
    );
    expect(f.sshScripts.some((s) => s.script.includes("pod-selected="))).toBe(
      false,
    );
  });

  it("reads a lockfile the block names, and a pod with no cache asks nothing of either", async () => {
    const f = await cacheFake({ "api/uv.lock": "version = 1\n" });
    await provisionPod(
      podInputFor(f, {
        entries: cacheEntries({ uv: { lockfile: "api/uv.lock" } }),
      }),
      f.deps,
    );
    const uv = findScript(f, "pod-selected=");
    expect(uv).toContain("UV_CACHE_DIR='/var/cache/hq/uv'");
    // the volume is another filesystem than the clone: uv copies instead of warning on every install
    expect(uv).toContain("UV_LINK_MODE='copy'");

    const plain = await cacheFake({});
    await provisionPod(podInputFor(plain), plain.deps);
    expect(plain.sshScripts.some((s) => s.script === ARCH_PROBE)).toBe(false);
    expect(findScript(plain, "pod-selected=")).not.toContain(
      "docker volume create",
    );
  });

  it("a single container refuses `cache`: it has no pod to share it with", async () => {
    const f = await containerFake();
    f.input.manifest.cache = [
      {
        manager: "pnpm",
        lockfile: "pnpm-lock.yaml",
        path: "/var/cache/hq/pnpm",
      },
    ];
    await expect(provision(f.input, f.deps)).rejects.toThrow(
      /`cache` is a pod feature/,
    );
    expect(f.sshScripts).toHaveLength(0);
  });
});

describe("container cache prune", () => {
  it("removes every labelled volume no container uses and keeps the rest (the script, run against a fake docker)", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hq-cache-prune-"));
    const log = path.join(dir, "calls");
    // volumes: a (unused), b (a container uses it), c (unused, but rm fails: raced into use)
    fs.writeFileSync(
      path.join(dir, "docker"),
      `#!/bin/sh
echo "$*" >> '${log}'
case "$1 $2" in
  "volume ls") printf 'a\\nb\\nc\\n' ;;
  "ps -aq") case "$*" in *volume=b*) echo deadbeef ;; esac ;;
  "volume rm") [ "$3" = c ] && exit 1; exit 0 ;;
esac
`,
      { mode: 0o755 },
    );
    const r = spawnSync("sh", ["-c", cachePruneScript()], {
      env: { PATH: `${dir}:${process.env.PATH ?? "/usr/bin:/bin"}` },
      encoding: "utf8",
    });
    expect(r.status).toBe(0);
    expect(parseCachePrune(r.stdout)).toEqual({
      removed: ["a"],
      kept: ["b", "c"],
    });
    const calls = fs.readFileSync(log, "utf8");
    expect(calls).toContain(`volume ls -q --filter label=${CACHE_LABEL}=1`);
    expect(calls).not.toContain("volume rm b");
  });

  it("a cut-off answer is an error, never an empty prune", () => {
    expect(() => parseCachePrune("cache-removed=a\n")).toThrow(/cache-done/);
  });

  it("runs the script on the host the spec names and reports what it did", async () => {
    const f = await containerFake({
      sshHook: (script) =>
        script.includes("cache-done=1")
          ? "cache-removed=hq-cache-old\ncache-kept=hq-cache-live\ncache-done=1\n"
          : undefined,
    });
    const r = await pruneCacheVolumes(f.input.spec, f.deps);
    expect(r).toEqual({
      host: f.input.spec.id,
      removed: ["hq-cache-old"],
      kept: ["hq-cache-live"],
    });
    expect(renderCachePrune(r)).toBe(
      [
        "removed hq-cache-old",
        "kept hq-cache-live (a container uses it)",
        `host ${f.input.spec.id}: 1 cache volume(s) removed, 1 in use`,
      ].join("\n"),
    );
  });
});

describe("images/entrypoint.sh prepare_caches", () => {
  const ENTRYPOINT = path.resolve(
    __dirname,
    "..",
    "..",
    "..",
    "..",
    "images",
    "entrypoint.sh",
  );
  const haveJq = spawnSync("jq", ["--version"]).status === 0;
  const bashIt = haveJq ? it : it.skip;

  function run(paths: string[]) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hq-cache-entry-"));
    const manifest = path.join(dir, "manifest.json");
    fs.writeFileSync(
      manifest,
      JSON.stringify({
        cache: paths.map((p) => ({ manager: "pnpm", lockfile: "x", path: p })),
      }),
    );
    // mkdir and chown are recorded, never run: the paths are the container's.
    const r = spawnSync(
      "bash",
      [
        "-c",
        `. '${ENTRYPOINT}'
mkdir() { echo "mkdir $*"; }
chown() { echo "chown $*"; }
CFG_REPO_USER=developer
prepare_caches`,
      ],
      {
        env: {
          PATH: process.env.PATH ?? "/usr/bin:/bin",
          FACTORY_ENTRYPOINT_SOURCED: "1",
          FACTORY_MANIFEST: manifest,
        },
        encoding: "utf8",
      },
    );
    return { code: r.status ?? -1, out: r.stdout, err: r.stderr };
  }

  bashIt(
    "makes each mount point the repository user's, and nothing else",
    () => {
      const r = run(["/var/cache/hq/pnpm", "/var/cache/hq/uv"]);
      expect(r.code).toBe(0);
      expect(r.out).toContain("caches: 2 package-manager cache volume(s)");
      expect(
        r.out.split("\n").filter((l) => /^(mkdir|chown) /.test(l)),
      ).toEqual([
        "mkdir -p /var/cache/hq/pnpm",
        "chown developer:developer /var/cache/hq/pnpm",
        "mkdir -p /var/cache/hq/uv",
        "chown developer:developer /var/cache/hq/uv",
      ]);
    },
  );

  bashIt(
    "refuses a path outside /var/cache/hq before touching anything",
    () => {
      for (const bad of [
        "/home/developer",
        "/var/cache/hq/../../etc",
        "/var/cache/hq/a/b",
        "/var/cache/hq/",
      ]) {
        const r = run([bad]);
        expect(r.code).not.toBe(0);
        expect(r.out).toBe("");
        expect(r.err).toContain(`cache path ${bad}`);
      }
    },
  );

  bashIt("a manifest with no cache does nothing", () => {
    const r = run([]);
    expect(r.code).toBe(0);
    expect(r.out).toBe("");
  });
});
