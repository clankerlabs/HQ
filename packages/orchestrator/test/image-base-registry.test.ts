import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as fs from "node:fs";
import * as path from "node:path";
import YAML from "yaml";
import { tempDir, assertParts } from "@clankerlabs/common/testing";
import {
  dockerfileBaseImages,
  egressHosts,
  readDockerfiles,
  readProviderPlugins,
} from "../src/egress/hosts.ts";
import { readImageSources } from "../src/egress/sources.ts";
import { initHost } from "../src/init/init-host.ts";
import {
  hostImages,
  machineBuildArgs,
  machineImages,
  renderMachineImageBuild,
} from "../src/host/images.ts";
import type { OpenStackArgs, StackHandle } from "../src/host/deps.ts";
import {
  HostSpecSchema,
  type HostSpec,
  type HostSpecInput,
} from "../src/schema/host.ts";
import { REPO_ROOT } from "./helpers/specs.ts";

/**
 * Where the pinned base image of a build comes from (`image.baseRegistry`),
 * and who signs the images a host pulls (`image.signedBy`). The digest in the Dockerfiles is the
 * content's own hash, so a mirror that serves anything else fails the pull: the registry is the
 * only thing that changes. The live half (`docker buildx imagetools inspect` of the pinned index on
 * `mirror.gcr.io/library` and `docker.io/library`, both answering the same digest with linux/amd64 and
 * linux/arm64) is in the task's report; this holds the engine to it.
 */

const PINNED =
  /^(?<registry>[a-z0-9.:/-]+)\/node:22-bookworm-slim@(?<digest>sha256:[0-9a-f]{64})$/;
const DOCKERFILES = ["images/base/Dockerfile", "apps/gateway/Dockerfile"];
const read = (rel: string) =>
  fs.readFileSync(path.join(REPO_ROOT, rel), "utf8");

/** What `init host --profile docker` writes (both images built on the machine), with `image` added to. */
const machine = (image: Record<string, unknown> = {}): HostSpec => {
  const dir = tempDir("base-registry-");
  const r = initHost({ dir, profile: "docker", id: "here", gateway: true });
  assert.equal(r.ok, true);
  const raw = YAML.parse(
    fs.readFileSync(path.join(dir, r.written[0]!), "utf8"),
  ) as Record<string, unknown> & { image?: Record<string, unknown> };
  return HostSpecSchema.parse({
    ...raw,
    image: { ...raw.image, ...image },
  } as HostSpecInput);
};

const issues = (image: Record<string, unknown>) =>
  (
    HostSpecSchema.safeParse({
      id: "local",
      namePrefix: "local",
      machine: { provider: "existing" },
      runtime: "compose",
      transport: { provider: "local" },
      ingress: { provider: "none" },
      access: { provider: "none" },
      secrets: { provider: "orchestrator" },
      state: { backend: "file" },
      image,
    }).error?.issues ?? []
  ).map((i) => `${i.path.join(".")}: ${i.message}`);

describe("the Dockerfiles: one pinned base, from a registry the build names", () => {
  it("every FROM of an image is the same digest, under ${BASE_REGISTRY}, which defaults to Docker Hub", () => {
    const digests = new Set<string>();
    for (const file of DOCKERFILES) {
      const text = read(file);
      // Declared before the first FROM, so every stage's FROM can use it.
      const firstFrom = text.search(/^FROM /m);
      assert.match(
        text.slice(0, firstFrom),
        /^ARG BASE_REGISTRY=docker\.io\/library$/m,
      );
      const bases = dockerfileBaseImages(text);
      assert.equal(bases.length, 1);
      const m = PINNED.exec(bases[0]!);
      assert.deepEqual(
        { file, base: bases[0], pinned: m !== null },
        {
          file,
          base: bases[0],
          pinned: true,
        },
      );
      assert.equal(m!.groups!.registry, "docker.io/library");
      digests.add(m!.groups!.digest!);
      // No FROM names an image any other way (a stage name is not an image).
      for (const line of text.split("\n").filter((l) => /^FROM /.test(l)))
        assert.match(
          line,
          /^(FROM scratch AS egress|FROM os AS (?:engine|slim|factory-base)|FROM \$\{BASE_REGISTRY\}\/node:22-bookworm-slim@sha256:[0-9a-f]{64}( AS [a-z]+)?)$/,
        );
    }
    assert.equal(digests.size, 1);
  });

  it("a mirror changes where the digest comes from, never the digest", () => {
    for (const file of DOCKERFILES) {
      const text = read(file);
      const hub = PINNED.exec(dockerfileBaseImages(text)[0]!)!.groups!;
      for (const mirror of [
        "mirror.gcr.io/library",
        "public.ecr.aws/docker/library",
      ]) {
        const got = PINNED.exec(
          dockerfileBaseImages(text, { BASE_REGISTRY: mirror })[0]!,
        )!.groups!;
        assert.equal(got.registry, mirror);
        assert.equal(got.digest, hub.digest);
      }
    }
  });

  it("a FROM that names a variable no ARG declares is an error, not an empty registry", () => {
    assert.throws(
      () => dockerfileBaseImages("FROM ${NOWHERE}/node:22@sha256:aa\n"),
      {
        message: /names `NOWHERE`, which no ARG before the first FROM declares/,
      },
    );
    // An ARG after the first FROM belongs to a stage, not to the FROM lines.
    assert.throws(
      () =>
        dockerfileBaseImages(
          "FROM busybox AS a\nARG LATE=x\nFROM ${LATE}/node:22\n",
        ),
      { message: /`LATE`/ },
    );
  });
});

describe("image.baseRegistry", () => {
  it("is a build argument of `hq host images`, and absent is no argument at all", () => {
    assert.deepEqual(machineBuildArgs(machine()), {});
    const spec = machine({ baseRegistry: "mirror.gcr.io/library" });
    assert.deepEqual(machineBuildArgs(spec), {
      BASE_REGISTRY: "mirror.gcr.io/library",
    });
    const script = renderMachineImageBuild(
      machineImages(spec),
      "/opt/hq",
      undefined,
      machineBuildArgs(spec),
    );
    const builds = script
      .replace(/\\\n/g, " ")
      .split("\n")
      .filter((l) => /^docker build /.test(l));
    assert.equal(builds.length, 2);
    for (const line of builds)
      assert.ok(
        line.includes(" --build-arg 'BASE_REGISTRY=mirror.gcr.io/library'"),
        line,
      );
    assert.ok(
      !renderMachineImageBuild(machineImages(machine()), "/opt/hq").includes(
        "--build-arg",
      ),
    );
  });

  it("reaches the machine's build", async () => {
    const opened: OpenStackArgs[] = [];
    await hostImages(machine({ baseRegistry: "mirror.gcr.io/library" }), {
      automation: {
        open: async (args: OpenStackArgs): Promise<StackHandle> => {
          opened.push(args);
          return {
            preview: async () => ({ steps: [], summary: {} }),
            up: async () => ({}),
            refresh: async () => {},
            destroy: async () => ({ steps: [] }),
            outputs: async () => ({}),
            export: async () => ({ resources: [] }),
          };
        },
      },
      env: {},
      fetch: async (): Promise<never> => {
        throw new Error("no network in this test");
      },
      log: () => {},
      engineRoot: REPO_ROOT,
      revision: () => "r",
    });
    assertParts(opened[0]!.entry.input, {
      args: { BASE_REGISTRY: "mirror.gcr.io/library" },
    });
  });

  it("belongs to a host that builds its images, and is a registry path", () => {
    assert.deepEqual(
      issues({
        namespace: "localhost/hq",
        baseRegistry: "mirror.gcr.io/library",
      }),
      [],
    );
    assert.match(
      issues({
        namespace: "ghcr.io/acme",
        signedBy: "acme/hq@main",
        baseRegistry: "mirror.gcr.io/library",
      }).join("\n"),
      /^image\.baseRegistry: .*this host builds none/m,
    );
    for (const bad of [
      "mirror.gcr.io/library/",
      "https://mirror.gcr.io/library",
      "mirror.gcr.io/library/node:22",
      "Mirror.gcr.io",
    ])
      assert.deepEqual(
        {
          bad,
          issues:
            issues({ namespace: "localhost/hq", baseRegistry: bad }).length > 0,
        },
        {
          bad,
          issues: true,
        },
      );
  });

  it("is what `egress hosts` lists for the build: the mirror, not Docker Hub", () => {
    const egress = (spec: HostSpec) =>
      egressHosts({
        spec,
        sources: readImageSources(REPO_ROOT),
        dockerfiles: readDockerfiles(spec, REPO_ROOT),
        plugins: readProviderPlugins(),
      });
    const why = (spec: HostSpec, host: string) =>
      egress(spec)
        .find((h) => h.host === host)
        ?.why.join("\n") ?? "";
    const hub = machine();
    assert.ok(
      why(hub, "registry-1.docker.io").includes("images/base/Dockerfile"),
    );
    const mirrored = machine({ baseRegistry: "mirror.gcr.io/library" });
    assert.ok(
      why(mirrored, "mirror.gcr.io").includes("images/base/Dockerfile"),
    );
    assert.ok(
      why(mirrored, "mirror.gcr.io").includes("apps/gateway/Dockerfile"),
    );
    // Docker Hub may still be listed for another image (the web proxy's), never for the build.
    assert.ok(!why(mirrored, "registry-1.docker.io").includes("Dockerfile"));
  });
});

describe("image.signedBy", () => {
  it("is required where the namespace is a registry, and is a GitHub repository", () => {
    assert.match(
      issues({ namespace: "ghcr.io/acme" }).join("\n"),
      /^image\.signedBy: `image\.namespace` names a registry image \(ghcr\.io\/acme\).*set `image\.signedBy`/m,
    );
    assert.deepEqual(
      issues({ namespace: "ghcr.io/acme", signedBy: "acme/hq@main" }),
      [],
    );
    assert.match(
      issues({
        namespace: "ghcr.io/acme",
        signedBy: "https://github.com/acme/hq",
      }).join("\n"),
      /^image\.signedBy: a GitHub repository and the branch/m,
    );
    // The branch is part of the identity: a repository alone is not a signer.
    assert.match(
      issues({ namespace: "ghcr.io/acme", signedBy: "acme/hq" }).join("\n"),
      /^image\.signedBy: a GitHub repository and the branch/m,
    );
    // A net image or a gateway image from a registry names its signer too: the replica's is never assumed.
    assert.match(
      issues({ netImage: "registry.example/acme/factory-base:6" }).join("\n"),
      /^image\.signedBy: `image\.netImage` names a registry image \(registry\.example\/acme\/factory-base:6\)/m,
    );
    assert.deepEqual(
      issues({
        netImage: "registry.example/acme/factory-base:6",
        signedBy: "acme/hq@main",
      }),
      [],
    );
    // Images built on the machine are never pulled, so nobody signs them.
    assert.deepEqual(issues({ namespace: "localhost/hq" }), []);
  });
});

describe("images/sources.json: every download of an image build has both architectures", () => {
  // The downloads are a Feature's pins (images/features/src/<name>/sources.json), beside its install.sh.
  const withPins = (files: unknown) => {
    const dir = tempDir("pins-");
    // The downloads are the Features': one Feature folder holds the pins under test.
    fs.mkdirSync(path.join(dir, "images", "features", "src", "tool"), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(dir, "images", "sources.json"),
      read("images/sources.json"),
    );
    fs.writeFileSync(
      path.join(dir, "images", "features", "src", "tool", "sources.json"),
      JSON.stringify({ files }),
    );
    return dir;
  };
  const asset = {
    url: "https://example.org/tool-1.0-amd64.tgz",
    sha256: "0".repeat(64),
  };

  it("refuses a pin with one architecture: the other platform's build would have nothing to fetch", () => {
    assert.throws(
      () =>
        readImageSources(withPins({ tool: { version: "1.0", amd64: asset } })),
      { message: /files\.tool\.arm64/ },
    );
    assert.doesNotThrow(() =>
      readImageSources(
        withPins({
          tool: {
            version: "1.0",
            amd64: asset,
            arm64: { ...asset, url: "https://example.org/tool-1.0-arm64.tgz" },
          },
        }),
      ),
    );
  });

  it("the engine's own pin file holds both for every download", () => {
    for (const [name, file] of Object.entries(
      readImageSources(REPO_ROOT).files,
    ))
      assert.deepEqual(
        { name, amd64: !!file.amd64, arm64: !!file.arm64 },
        {
          name,
          amd64: true,
          arm64: true,
        },
      );
  });
});
