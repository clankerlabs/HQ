import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { loadAction } from "./helpers/run-workflow-step";

/**
 * The `publish-images` action a repository's rendered `images.yml` calls once both platforms are built:
 * it joins each image's per-platform digests under the exact tag, refuses an index that does not hold
 * exactly linux/amd64 and linux/arm64, signs the index keyless with cosign and moves the base image's
 * float. Its shape is pinned against the YAML, and the steps that decide something are EXECUTED with a
 * stand-in `docker` and `cosign`.
 */
const { raw, doc, steps, named } = loadAction("publish-images");
const code = raw
  .split("\n")
  .filter((l) => !/^\s*#/.test(l))
  .join("\n");

const AMD = `sha256:${"a".repeat(64)}`;
const ARM = `sha256:${"b".repeat(64)}`;
const GW_AMD = `sha256:${"c".repeat(64)}`;
const GW_ARM = `sha256:${"d".repeat(64)}`;
const INDEX = `sha256:${"e".repeat(64)}`;
const BASE = "ghcr.io/acme/factory-base";
const GATEWAY = "ghcr.io/acme/factory-gateway";

/**
 * A `docker` that records its argv and answers `buildx imagetools inspect <ref> <mode>` from `table`
 * (keys `<ref> raw|manifest|image`; "missing" or "denied" fail the way a registry does), and a `cosign`
 * that records its argv.
 */
function tools(table: Record<string, string>, signed = false) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "publish-images-"));
  const bin = path.join(dir, "bin");
  fs.mkdirSync(bin);
  const log = path.join(dir, "calls.log");
  fs.writeFileSync(
    path.join(bin, "docker"),
    `#!/usr/bin/env bash
echo "docker $*" >> ${JSON.stringify(log)}
table=${JSON.stringify(JSON.stringify(table))}
if [ "$1 $2 $3" = "buildx imagetools inspect" ]; then
  case "$5 $6" in
    "--raw ") mode=raw ;;
    "--format {{json .Manifest}}") mode=manifest ;;
    "--format {{json .Image}}") mode=image ;;
    *) echo "unexpected inspect: $*" >&2; exit 2 ;;
  esac
  answer="$(printf '%s' "$table" | jq -r --arg k "$4 $mode" '.[$k] // "missing"')"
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
  // `cosign verify` finds this workflow's signature only on an image `signed` says carries it.
  fs.writeFileSync(
    path.join(bin, "cosign"),
    `#!/usr/bin/env bash\necho "cosign $*" >> ${JSON.stringify(log)}\n[ "$1" = verify ] && ${signed ? "exit 0" : "exit 1"}\nexit 0\n`,
    { mode: 0o755 },
  );
  return {
    dir,
    PATH: `${bin}:${process.env.PATH}`,
    calls: () => (fs.existsSync(log) ? fs.readFileSync(log, "utf8") : ""),
  };
}

function exec(
  step: { run?: string },
  t: { dir: string; PATH: string },
  env: Record<string, string>,
) {
  const output = path.join(t.dir, "output");
  fs.writeFileSync(output, "");
  const r = spawnSync("bash", ["-e", "-c", step.run!], {
    cwd: t.dir,
    encoding: "utf8",
    env: { PATH: t.PATH, GITHUB_OUTPUT: output, ...env },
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

/** The raw index the registry answers for a tag: one manifest per platform plus BuildKit's attestations. */
function index(...platforms: string[]) {
  return JSON.stringify({
    mediaType: "application/vnd.oci.image.index.v1+json",
    manifests: [
      ...platforms.map((p) => ({
        platform: { os: p.split("/")[0], architecture: p.split("/")[1] },
      })),
      ...platforms.map(() => ({
        platform: { os: "unknown", architecture: "unknown" },
        annotations: { "vnd.docker.reference.type": "attestation-manifest" },
      })),
    ],
  });
}

const CALLER = {
  GITHUB_EVENT_NAME: "push",
  BASE,
  GATEWAY,
  TAG: "v1.45.0",
  BASE_DIGESTS: `${AMD} ${ARM}`,
  GATEWAY_DIGESTS: `${GW_AMD} ${GW_ARM}`,
};

describe("the publish-images action is a composite that signs with the run's own identity", () => {
  it("is composite, takes the workflow's own token and reads no secrets context", () => {
    expect(doc.runs.using).toBe("composite");
    expect(doc.inputs.token!.default).toBe("${{ github.token }}");
    expect(code).not.toMatch(/\bsecrets\./);
    expect(code).not.toMatch(/permissions:/);
    // keyless: no key file, no password, no key reference anywhere
    expect(code).not.toMatch(/--key\b|COSIGN_PASSWORD|COSIGN_PRIVATE_KEY/);
  });

  it("uses only SHA-pinned actions, and the one cosign release", () => {
    const uses = steps.map((s) => s.uses).filter((u): u is string => !!u);
    expect(uses.map((u) => u.split("@")[0])).toEqual([
      "docker/setup-buildx-action",
      "docker/login-action",
      "sigstore/cosign-installer",
    ]);
    for (const u of uses) expect(u).toMatch(/@[0-9a-f]{40}$/);
    const installer = steps.find((s) =>
      s.uses?.startsWith("sigstore/cosign-installer"),
    )!;
    expect(installer.with!["cosign-release"]).toMatch(/^v\d+\.\d+\.\d+$/);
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

  it("signs the index by its digest, never a tag, and only after the platforms were checked", () => {
    const sign = named("Sign each image");
    expect(sign.i).toBeGreaterThan(named("Make each multi-arch image").i);
    expect(sign.step.run).toContain('cosign sign --yes "$ref"');
    expect(sign.step.run).toContain('sign "$BASE" "$BASE_DIGEST"');
    expect(sign.step.run).toContain('sign "$GATEWAY" "$GATEWAY_DIGEST"');
    expect(named("Move the base image's float").i).toBeGreaterThan(sign.i);
  });
});

describe("the publish-images action publishes the Dev Container Features", () => {
  it("from the engine checkout's images/features/src, to <namespace>/features, with the pinned Dev Containers CLI, after the images are signed", () => {
    const publish = named("Publish the Features");
    expect(publish.i).toBeGreaterThan(named("Sign each image").i);
    expect(publish.step["working-directory"]).toBe("${{ inputs.engine }}");
    const body = String(publish.step.run);
    expect(body).toMatch(
      /corepack pnpm dlx @devcontainers\/cli@\d+\.\d+\.\d+ features publish/,
    );
    expect(body).toContain('--namespace "$namespace/features"');
    expect(body).toContain("images/features/src");
    // The token reaches only the registry login: the CLI reads that login, not a variable of ours.
    expect(JSON.stringify(publish.step)).not.toContain("inputs.token");
    const engine = (doc.inputs as Record<string, { default?: string }>).engine;
    expect(engine?.default).toBe(".factory");
  });

  it("derives the namespace from the base image's repository", () => {
    const body = String(named("Publish the Features").step.run);
    const run = spawnSync(
      "bash",
      [
        "-c",
        `BASE=ghcr.io/acme/factory-base; ${body
          .split("\n")
          .filter((l) => /^namespace=/.test(l))
          .join("\n")}; echo "$namespace"`,
      ],
      { encoding: "utf8" },
    );
    expect(run.stdout.trim()).toBe("acme");
  });
});

describe("the publish-images action, executed", () => {
  describe("the inputs", () => {
    const step = named("Check the inputs").step;

    it("takes both images with a digest for each platform", () => {
      const t = tools({});
      const r = exec(step, t, CALLER);
      expect(r.status).toBe(0);
      expect(r.outputs).toEqual({
        registry: "ghcr.io",
        version: "1.45.0",
        major: "1",
      });
    });

    it("takes an image that was not built in this run (no digests)", () => {
      const r = exec(step, tools({}), { ...CALLER, BASE_DIGESTS: "" });
      expect(r.status).toBe(0);
    });

    it.each([
      [
        "one platform's digest alone",
        { BASE_DIGESTS: AMD },
        /one digest for each of linux\/amd64 and linux\/arm64/,
      ],
      [
        "three digests",
        { GATEWAY_DIGESTS: `${GW_AMD} ${GW_ARM} ${GW_AMD}` },
        /got 3/,
      ],
      ["a digest that is a tag", { BASE_DIGESTS: `${AMD} v1` }, /not a digest/],
      [
        "an image on another registry",
        { BASE: "docker.io/acme/x" },
        /ghcr\.io/,
      ],
      ["a tag that is not a release", { TAG: "latest" }, /not a release tag/],
      [
        "a pull request",
        { GITHUB_EVENT_NAME: "pull_request" },
        /not run for a pull request/,
      ],
    ])("refuses %s", (_, change, message) => {
      const r = exec(step, tools({}), { ...CALLER, ...change });
      expect(r.status).not.toBe(0);
      expect(r.out).toMatch(message);
      expect(r.outputs.version).toBeUndefined();
    });
  });

  describe("the multi-arch image", () => {
    const step = named("Make each multi-arch image").step;
    const both = (platforms: string[]) => ({
      [`${BASE}:v1.45.0 raw`]: index(...platforms),
      [`${BASE}:v1.45.0 manifest`]: JSON.stringify({ digest: INDEX }),
      [`${GATEWAY}:v1.45.0 raw`]: index(...platforms),
      [`${GATEWAY}:v1.45.0 manifest`]: JSON.stringify({ digest: INDEX }),
    });

    it("joins each platform's digest under the exact tag and answers the index's digest", () => {
      const t = tools(both(["linux/amd64", "linux/arm64"]));
      const r = exec(step, t, CALLER);
      expect(r.status).toBe(0);
      expect(r.outputs).toEqual({ base: INDEX, gateway: INDEX });
      const calls = t.calls();
      expect(calls).toContain(
        `docker buildx imagetools create --tag ${BASE}:v1.45.0 ${BASE}@${AMD} ${BASE}@${ARM}`,
      );
      expect(calls).toContain(
        `docker buildx imagetools create --tag ${GATEWAY}:v1.45.0 ${GATEWAY}@${GW_AMD} ${GATEWAY}@${GW_ARM}`,
      );
    });

    it.each([
      ["one platform", ["linux/amd64"]],
      ["two of the same", ["linux/amd64", "linux/amd64"]],
      ["a third platform", ["linux/amd64", "linux/arm64", "linux/riscv64"]],
    ])(
      "refuses an index that holds %s, before anything is signed",
      (_, platforms) => {
        const t = tools(both(platforms));
        const r = exec(step, t, CALLER);
        expect(r.status).not.toBe(0);
        expect(r.out).toContain("not linux/amd64 and linux/arm64");
        expect(r.outputs.base).toBeUndefined();
      },
    );

    it("makes no tag for an image that was not built in this run, and answers the digest the existing tag holds, so it is signed", () => {
      const t = tools(both(["linux/amd64", "linux/arm64"]));
      const r = exec(step, t, { ...CALLER, BASE_DIGESTS: "" });
      expect(r.status).toBe(0);
      expect(r.outputs).toEqual({ base: INDEX, gateway: INDEX });
      expect(t.calls()).not.toContain(`--tag ${BASE}:v1.45.0`);
      expect(t.calls()).toContain(`--tag ${GATEWAY}:v1.45.0`);
    });

    it("reads the blank the workflow joins two empty outputs with as no digests", () => {
      const t = tools(both(["linux/amd64", "linux/arm64"]));
      const r = exec(step, t, {
        ...CALLER,
        BASE_DIGESTS: " ",
        GATEWAY_DIGESTS: " ",
      });
      expect(r.status).toBe(0);
      expect(r.outputs).toEqual({ base: INDEX, gateway: INDEX });
      expect(t.calls()).not.toContain("imagetools create");
    });

    it("checks an existing tag's platforms like a new one's, and refuses one that does not exist", () => {
      const wrong = exec(step, tools(both(["linux/amd64"])), {
        ...CALLER,
        BASE_DIGESTS: "",
      });
      expect(wrong.status).not.toBe(0);
      expect(wrong.out).toContain("not linux/amd64 and linux/arm64");
      const missing = exec(step, tools({}), { ...CALLER, BASE_DIGESTS: "" });
      expect(missing.status).not.toBe(0);
      expect(missing.out).toMatch(
        /was not built in this run and does not exist/,
      );
    });
  });

  describe("the signature", () => {
    const step = named("Sign each image").step;
    const WORKFLOW_REF = "acme/hq/.github/workflows/images.yml@refs/heads/main";
    const VERIFY = (repo: string) =>
      `cosign verify --certificate-oidc-issuer https://token.actions.githubusercontent.com --certificate-identity https://github.com/${WORKFLOW_REF} ${repo}@${INDEX}`;
    const env = {
      BASE,
      GATEWAY,
      BASE_DIGEST: INDEX,
      GATEWAY_DIGEST: INDEX,
      WORKFLOW_REF,
    };

    it("signs each published index by digest, keyless", () => {
      const t = tools({});
      const r = exec(step, t, env);
      expect(r.status).toBe(0);
      expect(t.calls().trim().split("\n")).toEqual([
        VERIFY(BASE),
        `cosign sign --yes ${BASE}@${INDEX}`,
        VERIFY(GATEWAY),
        `cosign sign --yes ${GATEWAY}@${INDEX}`,
      ]);
    });

    it("a tag that exists but was left unsigned is signed by the rerun", () => {
      // The rerun hands the action no digests (nothing was built); the digest the tag holds is
      // signed because this workflow's signature is not on it.
      const t = tools({}, false);
      exec(step, t, { ...env, GATEWAY_DIGEST: "" });
      expect(t.calls()).toContain(`cosign sign --yes ${BASE}@${INDEX}`);
    });

    it("an image that already carries this workflow's signature is not signed twice", () => {
      const t = tools({}, true);
      const r = exec(step, t, env);
      expect(r.status).toBe(0);
      expect(t.calls()).not.toContain("cosign sign");
      expect(r.out).toContain("already carries this workflow's signature");
    });

    it("signs nothing that was not published in this run", () => {
      const t = tools({});
      exec(step, t, { ...env, BASE_DIGEST: "", GATEWAY_DIGEST: "" });
      expect(t.calls()).toBe("");
    });
  });

  describe("the float", () => {
    const step = named("Move the base image's float").step;
    const FLOAT = `${BASE}:1`;
    /** One platform's config (an older single-platform float) or one per platform (a multi-arch float). */
    const image = (version: string | undefined, multi = true) => {
      const config = {
        config: {
          Labels: version
            ? { "org.opencontainers.image.version": version }
            : {},
        },
      };
      return JSON.stringify(
        multi ? { "linux/amd64": config, "linux/arm64": config } : config,
      );
    };
    const run = (
      table: Record<string, string>,
      extra: Record<string, string> = {},
    ) => {
      const t = tools(table);
      const r = exec(step, t, {
        BASE,
        TAG: "v1.45.0",
        VERSION: "1.45.0",
        MAJOR: "1",
        ...extra,
      });
      return { ...r, moved: /imagetools create/.test(t.calls()), t };
    };

    it("is made when there is none, as a copy of the exact tag (the same digest, so the same signature)", () => {
      const r = run({});
      expect(r.status).toBe(0);
      expect(r.t.calls()).toContain(
        `docker buildx imagetools create --tag ${FLOAT} ${BASE}:v1.45.0`,
      );
    });

    it("moves forward from a multi-arch float and from a single-platform one, and stays on the same version", () => {
      expect(run({ [`${FLOAT} image`]: image("v1.44.0") }).moved).toBe(true);
      expect(run({ [`${FLOAT} image`]: image("v1.44.0", false) }).moved).toBe(
        true,
      );
      expect(run({ [`${FLOAT} image`]: image("v1.45.0") }).moved).toBe(true);
      expect(run({ [`${FLOAT} image`]: image("v1.9.0") }).moved).toBe(true);
    });

    it("never moves backward", () => {
      const r = run({ [`${FLOAT} image`]: image("v1.46.0") });
      expect(r.status).toBe(0);
      expect(r.moved).toBe(false);
      expect(r.out).toContain("newer than 1.45.0");
    });

    it("leaves a float that does not say its version, and one it cannot read", () => {
      expect(run({ [`${FLOAT} image`]: image(undefined) }).moved).toBe(false);
      const denied = run({ [`${FLOAT} image`]: "denied" });
      expect(denied.status).not.toBe(0);
      expect(denied.moved).toBe(false);
    });

    it("is never moved by a pre-release", () => {
      const r = run({}, { VERSION: "1.46.0-rc.1", TAG: "v1.46.0-rc.1" });
      expect(r.status).toBe(0);
      expect(r.moved).toBe(false);
    });
  });
});
