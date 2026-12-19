import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { loadAction } from "./helpers/run-workflow-step";

/**
 * The `build-images` action a repository's rendered `images.yml` calls:
 * it builds the two images from the engine checkout for ONE platform and pushes each by digest to the
 * repository's own registry (`publish-images` names, signs and floats them: tests/publish-images-action.test.ts).
 * Its shape is pinned against the YAML (a composite action, no `secrets` context, no permission of its
 * own, nothing but SHA-pinned actions, no expression in a run body), and the steps that decide
 * something (the input checks, the exact-tag check) are EXECUTED, with a stand-in `docker`.
 */
const { raw, doc, steps, named } = loadAction("build-images");
const code = raw
  .split("\n")
  .filter((l) => !/^\s*#/.test(l))
  .join("\n");

/** A checkout holding what the action reads from the engine, and a `docker` that records its argv. */
function sandbox(version = "1.45.0") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "build-images-"));
  const put = (rel: string, text: string) => {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), text);
  };
  put(".factory/images/base/Dockerfile", "FROM scratch\n");
  put(".factory/apps/gateway/Dockerfile", "FROM scratch\n");
  put(
    ".factory/replica.json",
    JSON.stringify({
      baseImage: "factory-base",
      gatewayImage: "factory-gateway",
    }),
  );
  put(
    ".factory/packages/orchestrator/src/engine-range.ts",
    `export const ENGINE_VERSION = "${version}"; // the release\n`,
  );
  return { dir };
}

/** A `docker` whose `buildx imagetools inspect <ref>` answers from `table` (ref to stdout, or "missing" / "denied"). */
function fakeDocker(dir: string, table: Record<string, string>) {
  const bin = path.join(dir, "bin");
  fs.mkdirSync(bin, { recursive: true });
  const file = path.join(bin, "docker");
  fs.writeFileSync(
    file,
    `#!/usr/bin/env bash
echo "$*" >> ${JSON.stringify(path.join(dir, "docker.log"))}
table=${JSON.stringify(JSON.stringify(table))}
if [ "$1 $2 $3" = "buildx imagetools inspect" ]; then
  answer="$(printf '%s' "$table" | jq -r --arg r "$4" '.[$r] // "missing"')"
  case "$answer" in
    missing) echo "ERROR: $4: not found" >&2; exit 1 ;;
    denied) echo "ERROR: denied: requested access to the resource is denied" >&2; exit 1 ;;
    *) printf '%s' "$answer"; exit 0 ;;
  esac
fi
exit 0
`,
    { mode: 0o755 },
  );
  return {
    PATH: `${bin}:${process.env.PATH}`,
    log: path.join(dir, "docker.log"),
  };
}

function exec(
  step: { run?: string },
  dir: string,
  env: Record<string, string>,
) {
  const output = path.join(dir, "output");
  fs.writeFileSync(output, "");
  const r = spawnSync("bash", ["-e", "-c", step.run!], {
    cwd: dir,
    encoding: "utf8",
    env: { PATH: process.env.PATH, GITHUB_OUTPUT: output, ...env },
  });
  const outputs = Object.fromEntries(
    fs
      .readFileSync(output, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]),
  );
  return { status: r.status, out: r.stdout + r.stderr, outputs };
}

const CALLER = {
  GITHUB_EVENT_NAME: "push",
  GITHUB_REPOSITORY_OWNER: "Acme-Labs",
  ENGINE: ".factory",
  NAMESPACE: "",
  VERSION: "",
  PUSH: "true",
  REBUILD: "false",
  PLATFORM: "linux/arm64",
};

describe("the build-images action is a composite with one credential", () => {
  it("is composite, takes the workflow's own token and reads no secrets context", () => {
    expect(doc.runs.using).toBe("composite");
    expect(doc.inputs.token!.default).toBe("${{ github.token }}");
    expect(code).not.toMatch(/\bsecrets\./);
    expect(code).not.toMatch(/id-token|permissions:/);
  });

  it("uses only SHA-pinned actions, and installs nothing itself", () => {
    const uses = steps.map((s) => s.uses).filter((u): u is string => !!u);
    expect(uses.map((u) => u.split("@")[0])).toEqual([
      "docker/setup-buildx-action",
      "docker/login-action",
      "docker/build-push-action",
      "docker/build-push-action",
    ]);
    for (const u of uses) expect(u).toMatch(/@[0-9a-f]{40}$/);
    expect(raw).not.toMatch(
      /pulumi|curl[^\n]*\|\s*(sudo\s+)?(ba)?sh|npm |npx /i,
    );
  });

  it("every run step names bash, and no run body holds an expression", () => {
    for (const s of steps.filter((x) => x.run !== undefined)) {
      expect({ step: s.name, shell: s.shell }).toEqual({
        step: s.name,
        shell: "bash",
      });
      const body = (s.run ?? "")
        .split("\n")
        .filter((l) => !/^\s*#/.test(l))
        .join("\n");
      expect({ step: s.name, expr: /\$\{\{/.test(body) }).toEqual({
        step: s.name,
        expr: false,
      });
    }
  });

  it("the token reaches only the registry login", () => {
    const holders = steps.filter((s) =>
      JSON.stringify(s).includes("inputs.token"),
    );
    expect(holders.map((s) => s.uses?.split("@")[0])).toEqual([
      "docker/login-action",
    ]);
  });

  it("builds both Dockerfiles for the one platform, by digest, with provenance and a bill of materials, and links the image to the calling repository", () => {
    const builds = steps.filter((s) => s.uses?.startsWith("docker/build-push"));
    expect(builds.map((s) => s.with!.file)).toEqual([
      "${{ inputs.engine }}/images/base/Dockerfile",
      "${{ inputs.engine }}/apps/gateway/Dockerfile",
    ]);
    for (const b of builds) {
      expect(b.with!.provenance).toBe("mode=max");
      expect(b.with!.sbom).toBe(true);
      expect(b.with!.platforms).toBe("${{ inputs.platform }}");
      // no tag: each platform's image is pushed by its digest, and publish-images names the index
      expect(b.with!.push).toBeUndefined();
      expect(b.with!.outputs).toBe(
        "type=image,push-by-digest=true,name-canonical=true,push=${{ inputs.push }}",
      );
      expect(b.with!.tags).toMatch(
        /^\$\{\{ steps\.resolve\.outputs\.(base|gateway) \}\}$/,
      );
      // one build cache per platform: an arm64 layer never answers an amd64 build
      expect(String(b.with!["cache-to"])).toContain(
        "${{ steps.resolve.outputs.arch }}",
      );
      expect(String(b.with!.labels)).toContain(
        "org.opencontainers.image.source=${{ github.server_url }}/${{ github.repository }}",
      );
      // a build that already has its exact tag is skipped
      expect(b.if).toMatch(/steps\.exists\.outputs\.(base|gateway) != 'true'/);
    }
  });

  it("names no tag and signs nothing: both are publish-images' work, once every platform is there", () => {
    expect(steps.filter((s) => /float/i.test(s.name ?? ""))).toEqual([]);
    expect(code).not.toMatch(/cosign|imagetools create/);
    expect(doc.inputs.platform!.required).toBe(true);
    expect(Object.keys(doc.outputs!)).toEqual(
      expect.arrayContaining(["base-digest", "gateway-digest", "tag"]),
    );
    expect(doc.outputs!["base-digest"]!.value).toBe(
      "${{ steps.base.outputs.digest }}",
    );
  });
});

describe("the build-images action, executed", () => {
  const resolve = named("Check the inputs").step;

  it("names both images in the owner's namespace, lower case, and reads the engine's version", () => {
    const { dir } = sandbox("1.45.0");
    const r = exec(resolve, dir, CALLER);
    expect(r.status).toBe(0);
    expect(r.outputs).toMatchObject({
      namespace: "ghcr.io/acme-labs",
      registry: "ghcr.io",
      version: "1.45.0",
      tag: "v1.45.0",
      major: "1",
      base: "ghcr.io/acme-labs/factory-base",
      gateway: "ghcr.io/acme-labs/factory-gateway",
      arch: "arm64",
    });
  });

  it("takes a namespace and a version that are given", () => {
    const { dir } = sandbox();
    const r = exec(resolve, dir, {
      ...CALLER,
      NAMESPACE: "ghcr.io/acme/team",
      VERSION: "2.0.0-rc.1",
    });
    expect(r.status).toBe(0);
    expect(r.outputs).toMatchObject({
      base: "ghcr.io/acme/team/factory-base",
      tag: "v2.0.0-rc.1",
      major: "2",
    });
  });

  it.each([
    [
      "a namespace on another registry",
      { NAMESPACE: "registry.example.com/acme" },
      /ghcr\.io/,
    ],
    ["a namespace in upper case", { NAMESPACE: "ghcr.io/Acme" }, /lower case/],
    ["a namespace with no owner", { NAMESPACE: "ghcr.io" }, /ghcr\.io/],
    [
      "a version that is a tag",
      { VERSION: "v1.45.0" },
      /not a release version/,
    ],
    ["a version that is a float", { VERSION: "1" }, /not a release version/],
    ["push that is not a boolean", { PUSH: "yes" }, /true or false/],
    ["rebuild that is not a boolean", { REBUILD: "1" }, /true or false/],
    ["no platform", { PLATFORM: "" }, /linux\/amd64 or linux\/arm64/],
    [
      "two platforms in one run",
      { PLATFORM: "linux/amd64,linux/arm64" },
      /one per run/,
    ],
    [
      "a platform it does not build",
      { PLATFORM: "linux/s390x" },
      /linux\/amd64 or linux\/arm64/,
    ],
    [
      "an engine outside the workspace",
      { ENGINE: "../engine" },
      /inside the workspace/,
    ],
    ["an absolute engine path", { ENGINE: "/etc" }, /inside the workspace/],
    [
      "a pull request",
      { GITHUB_EVENT_NAME: "pull_request" },
      /not run for a pull request/,
    ],
    [
      "a pull_request_target run",
      { GITHUB_EVENT_NAME: "pull_request_target" },
      /not run for a pull request/,
    ],
  ])("refuses %s", (_, change, message) => {
    const { dir } = sandbox();
    const r = exec(resolve, dir, { ...CALLER, ...change });
    expect(r.status).not.toBe(0);
    expect(r.out).toMatch(message);
    expect(r.outputs.base).toBeUndefined();
  });

  it("refuses an engine checkout that has no Dockerfile", () => {
    const { dir } = sandbox();
    fs.rmSync(path.join(dir, ".factory/apps/gateway/Dockerfile"));
    const r = exec(resolve, dir, CALLER);
    expect(r.status).not.toBe(0);
    expect(r.out).toContain("check the engine out first");
  });

  describe("the exact tags", () => {
    const step = named("Which exact tags").step;
    const env = (
      docker: { PATH: string },
      extra: Record<string, string> = {},
    ) => ({
      PATH: docker.PATH,
      BASE: "ghcr.io/acme/factory-base",
      GATEWAY: "ghcr.io/acme/factory-gateway",
      TAG: "v1.45.0",
      PUSH: "true",
      REBUILD: "false",
      ...extra,
    });

    it("an exact tag that exists is not pushed again, one that does not is", () => {
      const { dir } = sandbox();
      const docker = fakeDocker(dir, {
        "ghcr.io/acme/factory-base:v1.45.0": "Name: x",
      });
      const r = exec(step, dir, env(docker));
      expect(r.status).toBe(0);
      expect(r.outputs).toMatchObject({ base: "true", gateway: "false" });
    });

    it("rebuild and a push that is off both skip the question", () => {
      const { dir } = sandbox();
      const docker = fakeDocker(dir, {
        "ghcr.io/acme/factory-base:v1.45.0": "Name: x",
      });
      for (const extra of [{ REBUILD: "true" }, { PUSH: "false" }] as Record<
        string,
        string
      >[]) {
        const r = exec(step, dir, env(docker, extra));
        expect(r.outputs).toMatchObject({ base: "false", gateway: "false" });
      }
    });

    it("an answer that is not 'not found' stops the run: no tag is overwritten on a guess", () => {
      const { dir } = sandbox();
      const docker = fakeDocker(dir, {
        "ghcr.io/acme/factory-base:v1.45.0": "denied",
      });
      const r = exec(step, dir, env(docker));
      expect(r.status).not.toBe(0);
      expect(r.out).toContain(
        "could not read ghcr.io/acme/factory-base:v1.45.0",
      );
    });
  });
});
