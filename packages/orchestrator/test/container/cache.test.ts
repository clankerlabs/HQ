import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import * as yaml from "yaml";
import { tempDir, assertParts } from "@clankerlabs/common/testing";
import { readDevcontainer } from "../../src/devcontainer/read.ts";
import {
  ARCH_PROBE,
  CACHE_LABEL,
  cachePruneScript,
  cacheVolumeName,
  parseArch,
  parseCachePrune,
  pruneCacheVolumes,
  renderCachePrune,
} from "../../src/container/cache.ts";
import { provision } from "../../src/container/single-container.ts";
import { provisionPod } from "../../src/container/pod-provision.ts";
import { buildPodModel } from "../../src/pod/build.ts";
import { composeDocument } from "../../src/runtime/compose/render.ts";
import { planPod } from "../../src/plan/plan.ts";
import { podPaths } from "../../src/container/layout.ts";
import { podEgress } from "../../src/container/egress.ts";
import { fleetCrossCheck } from "../../src/validate/validate.ts";
import type { Route } from "../helpers/fake-fetch.ts";
import { acmeHost, memberFile, podRead } from "../helpers/pod-read.ts";
import {
  containerFake,
  defaultPodEntries,
  findScript,
  heredocFile,
  podInputFor,
  type FakeOptions,
} from "./helpers.ts";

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
    assert.equal(r.ok, true);
    if (!r.ok) return;
    assert.deepEqual(r.manifest.cache, [
      {
        manager: "pnpm",
        lockfile: "pnpm-lock.yaml",
        path: "/var/cache/hq/pnpm",
      },
      { manager: "uv", lockfile: "api/uv.lock", path: "/var/cache/hq/uv" },
    ]);
    // the last key of the manifest, where the schema declares it
    assert.equal(Object.keys(r.manifest).at(-1), "cache");
  });

  it("an empty block is no cache, and a file without one has no key at all", () => {
    const none = read({});
    assert.equal(none.ok && "cache" in none.manifest, false);
    const absent = readDevcontainer(memberFile(3000, "web"), {
      label: "t",
      hostRef: "./hosts/acme-hel1.yml",
    });
    assert.equal(absent.ok && "cache" in absent.manifest, false);
  });

  it("refuses an unknown manager, a lockfile outside the repository, and a name the cache owns set elsewhere", () => {
    const unknown = read({ yarn: {} });
    assert.equal(unknown.ok, false);
    const escape = read({ pnpm: { lockfile: "../pnpm-lock.yaml" } });
    assert.equal(escape.ok, false);
    const clash = read({ uv: {} }, { containerEnv: { UV_CACHE_DIR: "/tmp" } });
    assert.equal(clash.ok, false);
    if (!clash.ok)
      assert.match(clash.errors.join("\n"), /UV_CACHE_DIR.*already declared/);
    // uv's fixed setting is the cache's too
    const mode = read(
      { uv: {} },
      { containerEnv: { UV_LINK_MODE: "hardlink" } },
    );
    assert.equal(mode.ok, false);
    if (!mode.ok)
      assert.match(mode.errors.join("\n"), /UV_LINK_MODE.*already declared/);
  });

  it("is a request the fleet entry grants: refused without `allow.cache`, read with it", () => {
    const refused = podRead(cacheEntries({ pnpm: {} }, {}), {
      pod: { default: "acme/other" },
    });
    const hello = refused.repos.find((r) => r.slug === "acme/hello")!;
    const read = hello.devcontainer;
    assert.equal(read.status, "invalid");
    if (read.status !== "invalid") throw new Error("expected a refusal");
    assert.ok(read.errors.join("\n").includes("`allow: { cache: true }`"));
    const granted = podRead(cacheEntries({ pnpm: {} }, { cache: true }), {
      pod: { default: "acme/other" },
    });
    assert.equal(
      granted.repos.find((r) => r.slug === "acme/hello")!.devcontainer.status,
      "resolved",
    );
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
    assert.match(name, /^hq-cache-hello-pnpm-amd64-[0-9a-f]{16}$/);
    assert.equal(cacheVolumeName({ ...key }), name);
    for (const other of [
      { slug: "other/hello" },
      { arch: "arm64" as const },
      { manager: "npm" },
      { lockfile: "app/pnpm-lock.yaml" },
      { lockSha256: "b".repeat(64) },
    ])
      assert.notEqual(cacheVolumeName({ ...key, ...other }), name);
    // a name Docker takes, whatever the repository is called
    assert.match(
      cacheVolumeName({ ...key, slug: "acme/My.Repo_Name" }),
      /^hq-cache-my-repo-name-pnpm-amd64-/,
    );
  });

  it("the architecture is Docker's, in the image platforms' names; anything else is refused", () => {
    assert.equal(parseArch("x86_64\n"), "amd64");
    assert.equal(parseArch("aarch64"), "arm64");
    assert.throws(() => parseArch("riscv64"), {
      message: /riscv64.*amd64 or arm64/,
    });
    assert.throws(() => parseArch(""));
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
    assert.deepEqual(m.shared, [
      {
        key: "hello-cache-pnpm",
        name: "hq-cache-hello-pnpm-amd64-0123",
        labels: { [CACHE_LABEL]: "1" },
      },
    ]);
    const hello = m.containers.find((c) => c.name === "hello")!;
    assert.deepEqual(hello.mounts.at(-1), {
      source: { volume: "hello-cache-pnpm" },
      target: "/var/cache/hq/pnpm",
    });
    const doc = composeDocument(m) as Doc;
    assert.ok(
      doc.services.hello!.volumes?.includes(
        "hello-cache-pnpm:/var/cache/hq/pnpm",
      ),
    );
    assert.deepEqual(doc.volumes["hello-cache-pnpm"], {
      name: "hq-cache-hello-pnpm-amd64-0123",
      labels: { [CACHE_LABEL]: "1" },
    });
    // the pod's own volumes stay compose's to name
    assert.deepEqual(doc.volumes["hello-repo-data"], {});
    // and the member that keeps no cache mounts none
    const other = doc.services.other!.volumes!;
    assert.equal(
      other.some((v) => v.includes("/var/cache/hq")),
      false,
    );
  });

  it("refuses a declared cache it was given no volume for, rather than leave it on the container's layer", () => {
    assert.throws(() => model(), {
      message: /pnpm cache at \/var\/cache\/hq\/pnpm.*no volume/,
    });
    assert.throws(
      () =>
        model([
          { manager: "pnpm", volume: "v", path: "/var/cache/hq/elsewhere" },
        ]),
      { message: /mounted elsewhere/ },
    );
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
    assert.equal(errors.length, 1);
    assert.match(
      errors[0]!,
      /^acme\/lab: `cache` cannot be kept by an isolated member .* would run in every other pod/,
    );
    assert.deepEqual(fleetCrossCheck(isolatedRead(undefined), []), []);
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
    assert.throws(
      () =>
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
      { message: /member `lab`: `cache` cannot be kept by an isolated member/ },
    );
  });
});

describe("provisionPod with a cache", () => {
  it("names the volume from the lockfile at the pod's commit, declares it in the compose file with its labels (no script makes it), mounts it and points pnpm at it", async () => {
    const f = await cacheFake({ "pnpm-lock.yaml": LOCK_A });
    await provisionPod(podInputFor(f, { entries: cacheEntries() }), f.deps);
    // the architecture is asked once, of the host
    assert.equal(f.sshScripts.filter((s) => s.script === ARCH_PROBE).length, 1);
    assert.equal(
      f.calls.filter((c) => c.url.includes("/contents/pnpm-lock.yaml")).length,
      1,
    );
    const script = findScript(f, "pod-selected=");
    const doc = yaml.parse(heredocFile(script, COMPOSE)) as Doc;
    const vol = doc.volumes["hello-cache-pnpm"] as {
      name: string;
      external?: boolean;
      labels: Record<string, string>;
    };
    assert.equal(vol.external, undefined);
    assert.match(vol.name, /^hq-cache-hello-pnpm-amd64-[0-9a-f]{16}$/);
    // its labels travel with the declaration: compose makes it, when absent, with them
    assertParts(vol.labels, {
      [CACHE_LABEL]: "1",
      [`${CACHE_LABEL}.repository`]: "acme/hello",
      [`${CACHE_LABEL}.manager`]: "pnpm",
    });
    // and no script of the engine makes a volume
    assert.ok(!script.includes("docker volume create"), script);
    // the env file every hook sources points both pnpm generations at the mount
    assert.ok(
      script.includes("npm_config_store_dir='/var/cache/hq/pnpm'"),
      script,
    );
    assert.ok(
      script.includes("pnpm_config_store_dir='/var/cache/hq/pnpm'"),
      script,
    );
    assert.ok(
      f.logs
        .join("\n")
        .includes(`acme/hello keeps pnpm's cache on ${vol.name}`),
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
    assert.equal(await volumeOf("bob", LOCK_A), alice);
    assert.notEqual(await volumeOf("bob", LOCK_B), alice);
    assert.notEqual(await volumeOf("bob", LOCK_A, "aarch64"), alice);
  });

  it("refuses a commit without the lockfile, naming it, before anything reaches the pod", async () => {
    const f = await cacheFake({});
    await assert.rejects(
      provisionPod(podInputFor(f, { entries: cacheEntries() }), f.deps),
      {
        message:
          /acme\/hello@111111111111 has no `pnpm-lock.yaml` \(HTTP 404.*cache\.pnpm\.lockfile/,
      },
    );
    assert.equal(
      f.sshScripts.some((s) => s.script.includes("pod-selected=")),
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
    assert.ok(uv.includes("UV_CACHE_DIR='/var/cache/hq/uv'"), uv);
    // the volume is another filesystem than the clone: uv copies instead of warning on every install
    assert.ok(uv.includes("UV_LINK_MODE='copy'"), uv);

    const plain = await cacheFake({});
    await provisionPod(podInputFor(plain), plain.deps);
    assert.equal(
      plain.sshScripts.some((s) => s.script === ARCH_PROBE),
      false,
    );
    assert.ok(
      !findScript(plain, "pod-selected=").includes("docker volume create"),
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
    await assert.rejects(provision(f.input, f.deps), {
      message: /`cache` is a pod feature/,
    });
    assert.equal(f.sshScripts.length, 0);
  });
});

describe("container cache prune", () => {
  it("removes every labelled volume no container uses and keeps the rest (the script, run against a fake docker)", () => {
    const dir = tempDir("hq-cache-prune-");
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
    assert.equal(r.status, 0);
    assert.deepEqual(parseCachePrune(r.stdout), {
      removed: ["a"],
      kept: ["b", "c"],
    });
    const calls = fs.readFileSync(log, "utf8");
    assert.ok(
      calls.includes(`volume ls -q --filter label=${CACHE_LABEL}=1`),
      calls,
    );
    assert.ok(!calls.includes("volume rm b"), calls);
  });

  it("a cut-off answer is an error, never an empty prune", () => {
    assert.throws(() => parseCachePrune("cache-removed=a\n"), {
      message: /cache-done/,
    });
  });

  it("runs the script on the host the spec names and reports what it did", async () => {
    const f = await containerFake({
      sshHook: (script) =>
        script.includes("cache-done=1")
          ? "cache-removed=hq-cache-old\ncache-kept=hq-cache-live\ncache-done=1\n"
          : undefined,
    });
    const r = await pruneCacheVolumes(f.input.spec, f.deps);
    assert.deepEqual(r, {
      host: f.input.spec.id,
      removed: ["hq-cache-old"],
      kept: ["hq-cache-live"],
    });
    assert.equal(
      renderCachePrune(r),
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
    import.meta.dirname,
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
    const dir = tempDir("hq-cache-entry-");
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
      assert.equal(r.code, 0);
      assert.ok(
        r.out.includes("caches: 2 package-manager cache volume(s)"),
        r.out,
      );
      assert.deepEqual(
        r.out.split("\n").filter((l) => /^(mkdir|chown) /.test(l)),
        [
          "mkdir -p /var/cache/hq/pnpm",
          "chown developer:developer /var/cache/hq/pnpm",
          "mkdir -p /var/cache/hq/uv",
          "chown developer:developer /var/cache/hq/uv",
        ],
      );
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
        assert.notEqual(r.code, 0);
        assert.equal(r.out, "");
        assert.ok(r.err.includes(`cache path ${bad}`), r.err);
      }
    },
  );

  bashIt("a manifest with no cache does nothing", () => {
    const r = run([]);
    assert.equal(r.code, 0);
    assert.equal(r.out, "");
  });
});
