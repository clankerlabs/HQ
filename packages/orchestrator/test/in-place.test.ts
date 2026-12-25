import { describe, it, expect, beforeEach, afterEach } from "@jest/globals";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { run, type Io } from "../src/cli.js";
import { egressToken } from "../src/container/egress.js";
import { replicaRoot } from "../src/replica.js";
import { FEATURE_NAMES } from "../src/features/catalog.js";
import { runtimeOf } from "../src/runtime/index.js";
import {
  IN_PLACE_FEATURES,
  IN_PLACE_FEATURE_NAMES,
} from "../src/runtime/in-place/features.js";
import { buildInPlaceModel } from "../src/runtime/in-place/model.js";
import {
  antigravityEnvironment,
  platformGuidance,
  renderSetupScript,
  SANDBOX_PLATFORMS,
} from "../src/runtime/in-place/render.js";
import { hqRepoDir } from "../src/fleet/hq.js";
import { selectTargets, loadHqFleet } from "../src/fleet/list.js";

/**
 * The in-place runtime: a sandbox with no container runtime is set up by ONE script, rendered from the
 * fleet and from each repository's own dev-container file. These tests render it from real temporary
 * git repositories and the engine's real Feature folders, read it as text, check it with bash and
 * (where it is installed) shellcheck, and run the verb. The script RUNNING, twice, in a fresh Ubuntu
 * container is `in-place.net.test.ts`.
 */

const haveGit = spawnSync("git", ["--version"]).status === 0;
const maybe = haveGit ? describe : describe.skip;
const HOST_FIXTURE = path.join(
  __dirname,
  "fixtures",
  "manifests",
  "hosts",
  "acme-hel1.yml",
);

let tmp: string;
let hq: string;
let hqDir: string;
let env: NodeJS.ProcessEnv;

function git(cwd: string, ...args: string[]): void {
  const r = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8", env });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
}

function checkout(
  dir: string,
  origin: string,
  files: Record<string, string> = {},
) {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q", "-b", "main");
  git(dir, "remote", "add", "origin", origin);
  fs.writeFileSync(path.join(dir, "README.md"), `# ${path.basename(dir)}\n`);
  for (const [f, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    fs.writeFileSync(path.join(dir, f), text);
  }
  git(dir, "add", ".");
  git(dir, "commit", "-q", "-m", "first");
}

const entry = (slug: string) => `  - url: https://github.com/${slug}
    ref: main
    access:
      github:
        org: acme
`;

const APP = {
  name: "app",
  image: "acme/app",
  forwardPorts: [3000],
  portsAttributes: { "3000": { label: "web" } },
  features: {
    "ghcr.io/acme/features/python": {},
    "ghcr.io/acme/features/postgres": {},
    "ghcr.io/acme/features/tsx": { version: "4.20.6" },
    "ghcr.io/acme/features/mosh": {},
    "ghcr.io/devcontainers/features/docker-in-docker:2": {},
  },
  onCreateCommand: "echo post-clone-ran",
  postCreateCommand: {
    migrate: 'echo migrating "$DATABASE_URL"',
    "may fail": "false",
  },
  containerEnv: { NODE_ENV: "development", GREETING: 'it\'s "quoted"' },
  customizations: {
    orchestrator: {
      ports: { web: { auth: "none" } },
      lifecycle: { bestEffort: ["may fail"] },
      services: {
        postgres: {
          version: "image-provided",
          databases: ["app_dev", "app_test"],
          exports: { DATABASE_URL: "app_dev", TEST_DATABASE_URL: "app_test" },
        },
        redis: { exports: { url: "REDIS_URL" } },
      },
      env: {
        file: ".env.local",
        templated: {
          PUBLIC_URL: "https://{hostname}",
          ACCOUNT: "https://gateway.example/{host:accountId}",
          OWNER: "{user}",
        },
        secrets: ["API_TOKEN"],
        optionalSecrets: ["MAYBE_TOKEN"],
      },
    },
  },
};
const LIB = {
  name: "lib",
  image: "acme/lib",
  forwardPorts: [4000],
  portsAttributes: { "4000": { label: "lib" } },
  features: { "ghcr.io/acme/features/tsx": { version: "4.20.6" } },
  customizations: { orchestrator: { ports: { lib: { auth: "none" } } } },
};

function setup(
  devcontainers: Record<string, unknown | null> = { app: APP, lib: LIB },
) {
  checkout(hq, "git@github.com:acme/hq.git");
  fs.mkdirSync(path.join(hqDir, "hosts"), { recursive: true });
  fs.copyFileSync(HOST_FIXTURE, path.join(hqDir, "hosts", "acme-hel1.yml"));
  const names = Object.keys(devcontainers);
  fs.writeFileSync(
    path.join(hqDir, "factory.yml"),
    `version: 1\nhost: ./hosts/acme-hel1.yml\nrepos:\n${entry("acme/HQ")}${names.map((n) => entry(`acme/${n}`)).join("")}`,
  );
  for (const n of names) {
    const dc = devcontainers[n];
    checkout(
      path.join(tmp, n),
      `git@github.com:acme/${n}.git`,
      dc === null
        ? {}
        : { ".devcontainer/devcontainer.json": JSON.stringify(dc, null, 2) },
    );
  }
}

function model() {
  const load = loadHqFleet(path.join(hqDir, "factory.yml"), undefined, { env });
  if (load.status !== "ok") throw new Error(JSON.stringify(load));
  const { targets } = selectTargets(load.value, {});
  return buildInPlaceModel({
    grants: new Map(
      load.value.fleet.repos.flatMap((r) =>
        r.allow ? [[r.url, r.allow] as const] : [],
      ),
    ),
    hqRoot: hqRepoDir(load.value.hq.root),
    targets,
    readDevcontainerText: (t) => {
      const f = path.join(t.dir, ".devcontainer", "devcontainer.json");
      return fs.existsSync(f) ? fs.readFileSync(f, "utf8") : undefined;
    },
    root: replicaRoot(),
    env,
  });
}

async function cli(...argv: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const io: Io = { out: (s) => out.push(s), err: (s) => err.push(s), env };
  const code = await run(argv, io);
  return { code, out: out.join("\n"), err: err.join("\n") };
}

beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "in-place-")));
  hq = path.join(tmp, "hq");
  hqDir = path.join(hq, ".hq");
  env = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: tmp,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_AUTHOR_NAME: "t",
    GIT_AUTHOR_EMAIL: "t@example.test",
    GIT_COMMITTER_NAME: "t",
    GIT_COMMITTER_EMAIL: "t@example.test",
  };
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe("what each Feature is without a container", () => {
  it("decides every Feature of the catalog, and no other", () => {
    expect([...IN_PLACE_FEATURE_NAMES].sort()).toEqual(
      [...FEATURE_NAMES].sort(),
    );
    expect(Object.keys(IN_PLACE_FEATURES).sort()).toEqual(
      [...FEATURE_NAMES].sort(),
    );
  });

  it("names a reason for every Feature it skips", () => {
    for (const [name, how] of Object.entries(IN_PLACE_FEATURES))
      if (how.how === "skip")
        expect({ name, why: how.why }).toEqual({
          name,
          why: expect.stringMatching(/.{20}/),
        });
  });

  it("says a Feature needs pnpm exactly when its install script runs it", () => {
    for (const [name, how] of Object.entries(IN_PLACE_FEATURES)) {
      if (how.how !== "install") continue;
      const script = fs.readFileSync(
        path.join(replicaRoot(), "images/features/src", name, "install.sh"),
        "utf8",
      );
      expect({ name, pnpm: /\bpnpm add\b/.test(script) }).toEqual({
        name,
        pnpm: "node" in how,
      });
    }
  });

  it("runs no Feature that a container runtime or a published port would have to serve", () => {
    for (const name of ["inner-docker", "mosh", "tailscale", "preview-browser"])
      expect(
        IN_PLACE_FEATURES[name as keyof typeof IN_PLACE_FEATURES].how,
      ).toBe("skip");
  });
});

maybe("the in-place model of a fleet", () => {
  it("reads the Features, the services, the env and the hooks of each repository", () => {
    setup();
    const m = model();
    expect(m.repos.map((r) => [r.name, r.path])).toEqual([
      ["app", "../app"],
      ["lib", "../lib"],
    ]);
    // tsx is asked by both, with the same options: one install.
    expect(m.steps.map((s) => [s.name, s.words, s.usedBy])).toEqual([
      ["python", [], ["app"]],
      ["tsx", ["version=4.20.6"], ["app", "lib"]],
    ]);
    expect(m.skipped.map((s) => s.feature).sort()).toEqual([
      "inner-docker",
      "mosh",
    ]);
    expect(m.postgres).toMatchObject({
      port: 5432,
      databases: ["app_dev", "app_test"],
    });
    const app = m.repos[0]!;
    expect(app.envFile).toBe(".env.local");
    expect(app.secrets).toEqual(["API_TOKEN"]);
    expect(app.optionalSecrets).toEqual(["MAYBE_TOKEN"]);
    expect(app.hooks.postClone.map((h) => h.run)).toEqual([
      "echo post-clone-ran",
    ]);
    expect(app.hooks.provision.map((h) => [h.name, h.fatal])).toEqual([
      ["migrate", true],
      ["may fail", false],
    ]);
    expect(app.postgresExports).toEqual([
      ["DATABASE_URL", "app_dev"],
      ["TEST_DATABASE_URL", "app_test"],
    ]);
    expect(m.node).toBe(true);
    expect(m.pnpm).toMatch(/^\d+\.\d+\.\d+$/);
  });

  it("lists what it does not do: the standing limits, the skipped Features and what a repository declares", () => {
    setup();
    const limits = model().limits.join("\n");
    expect(limits).toMatch(/no isolation between the repositories/);
    expect(limits).toMatch(/no egress proxy of ours/);
    expect(limits).toMatch(/one person/);
    expect(limits).toMatch(/inner-docker is not installed/);
    expect(limits).toMatch(/mosh is not installed/);
    // A value only a pod has (its user's) is said; a port's hostname is that port on loopback.
    expect(limits).toMatch(/OWNER, ACCOUNT|ACCOUNT, OWNER/);
    expect(limits).not.toMatch(/PUBLIC_URL/);
    expect(model().repos[0]!.env).toContainEqual([
      "PUBLIC_URL",
      "http://localhost:3000",
    ]);
    // A redis the repository declares is started here, so it is no limit.
    expect(limits).not.toMatch(/services\.redis/);
  });

  it("does the same for two repositories that name the same Feature with different options: refused, naming both", () => {
    setup({
      app: APP,
      lib: {
        ...LIB,
        features: { "ghcr.io/acme/features/tsx": { version: "4.20.5" } },
      },
    });
    expect(() => model()).toThrow(
      /lib asks for tsx with `version=4\.20\.5` and app with `version=4\.20\.6`/,
    );
  });

  it("refuses a repository that is not checked out, and says how to fetch it", () => {
    setup();
    fs.rmSync(path.join(tmp, "lib"), { recursive: true });
    expect(() => model()).toThrow(
      /lib is not checked out next to the HQ: run `hq fleet clone` first/,
    );
  });

  it("clones a repository that has no dev-container file and does nothing else for it", () => {
    setup({ app: APP, plain: null });
    const m = model();
    const plain = m.repos.find((r) => r.name === "plain")!;
    expect(plain).not.toHaveProperty("envFile");
    expect(plain.hooks).toEqual({ postClone: [], provision: [] });
    expect(m.limits.join("\n")).toMatch(
      /plain: no \.devcontainer\/devcontainer\.json/,
    );
  });

  it("refuses an env name a shell would read as more than a name", () => {
    const bad = JSON.parse(JSON.stringify(APP));
    bad.customizations.orchestrator.env.secrets = ["API_TOKEN; rm -rf /"];
    setup({ app: bad });
    expect(() => model()).toThrow(
      /environment variable names are UPPER_SNAKE_CASE/,
    );
  });
});

maybe("the setup script", () => {
  const SECRET_VALUE = "s3cr3t-value-never-in-the-script";

  it("is the same text every time it is rendered from the same fleet", () => {
    setup();
    expect(renderSetupScript(model())).toBe(renderSetupScript(model()));
  });

  it("clones, installs the Features it keeps, starts Postgres, writes the env file and runs the hooks, in that order", () => {
    setup();
    const s = renderSetupScript(model());
    const at = (needle: string) => {
      const i = s.indexOf(needle);
      expect({ needle, found: i >= 0 }).toEqual({ needle, found: true });
      return i;
    };
    const order = [
      "clone_repo 'app' '../app' 'https://github.com/acme/app' 'main'",
      "install_feature 'python'",
      "install_feature 'tsx'",
      "setup_postgres\n",
      "write_env env_0",
      "post_clone_0 || return 1",
      "run_hook 'app' \"$DIR_0\" \"$ENV_0\" true 'migrate'",
    ].map(at);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(s).toMatch(
      /install_feature 'tsx' '[0-9a-f]{12}' 'version=4\.20\.6'/,
    );
    expect(s).toMatch(
      /run_hook 'app' "\$DIR_0" "\$ENV_0" false 'may fail' 'false'/,
    );
    // A skipped Feature is said, not run.
    expect(s).toMatch(/log 'feature mosh: skipped, /);
    expect(s).not.toMatch(/install_feature 'mosh'/);
  });

  it("embeds the Feature folders it runs, so it needs nothing beside itself", () => {
    setup();
    const s = renderSetupScript(model());
    for (const f of [
      "install-feature.sh",
      "src/python/install.sh",
      "src/python/devcontainer-feature.json",
      "src/tsx/install.sh",
    ])
      expect(s).toContain(`cat > "$FEATURES_DIR/${f}" <<'HQ_EMBEDDED_FILE'`);
    expect(s).not.toContain("src/mosh/");
    expect(s).toContain(
      fs
        .readFileSync(
          path.join(replicaRoot(), "images/features/src/tsx/install.sh"),
          "utf8",
        )
        .trimEnd(),
    );
  });

  it("reads secrets by name from the environment and holds no value", () => {
    setup();
    const s = renderSetupScript(model());
    expect(s).toContain(`ready 'app' "$DIR_0" 'API_TOKEN'`);
    expect(s).toMatch(/\$\{missing\[\*\]\}/);
    expect(s).toContain(
      `printf '%s=%s\\n' 'API_TOKEN' "$(sq "\${API_TOKEN}")"`,
    );
    // The optional one is written only when the sandbox holds it.
    expect(s).toContain(`if [ -n "\${MAYBE_TOKEN:-}" ]; then printf`);
    expect(s).not.toContain(SECRET_VALUE);
    // The env file is 0600 and rewritten only when its content changed.
    expect(s).toContain("cmp -s");
    expect(s).toContain("install -D -m 0600");
    // A literal value is written quoted, whatever it holds.
    expect(s).toContain(`"$(sq 'it'\\''s "quoted"')"`);
  });

  it("sets up each repository on its own: one not ready is left for later, one that fails is named, and neither stops the next", () => {
    setup();
    const s = renderSetupScript(model());
    // The HQ is the folder the script is in, unless told; a repository is checked right before its own setup.
    expect(s).toContain('[ -f "$(dirname "$0")/factory.yml" ]');
    expect(s).toContain("if ready 'app' \"$DIR_0\" 'API_TOKEN'; then");
    expect(s).toContain(
      "if setup_0; then note 'app' ok ''; else FAILED+=('app'); note 'app' failed \"$WHY\"; fi",
    );
    expect(s).toContain("if ready 'lib' \"$DIR_1\"; then");
    // A clone that fails, a fatal hook that fails: said, never the end of the script.
    expect(s).not.toMatch(/die "these are read from the environment/);
    expect(s).toMatch(
      /if ! as_dev env GIT_TERMINAL_PROMPT=0 git clone .*; then warn/,
    );
    expect(s).toMatch(/true 'migrate' 'echo migrating .*' \|\| return 1$/m);
    expect(s).toMatch(
      /if \[ "\$4" = true \]; then WHY=.*; printf 'error: %s\\n' .*; return 1; fi/,
    );
    // The dependencies come from the lockfile before any hook of the repository, and a hook that leaves a
    // link leading nowhere (a link into an image) is a failure, not a success.
    const setup0 = s.slice(
      s.indexOf("setup_0() {"),
      s.indexOf("if ready 'app'"),
    );
    expect(setup0.indexOf("install_deps 'app'")).toBeGreaterThan(0);
    expect(setup0.indexOf("install_deps 'app'")).toBeLessThan(
      setup0.indexOf("post_clone_0"),
    );
    expect(s).toContain('links_resolve \'app\' "$DIR_0" "$before" || return 1');
    expect(s).toContain(
      "pnpm install --frozen-lockfile --config.confirmModulesPurge=false",
    );
    // `--start` starts the services again and stops there, before anything is installed.
    const start = s.indexOf('if [ "$MODE" = start ]; then');
    expect(start).toBeGreaterThan(0);
    expect(start).toBeLessThan(s.indexOf("to_install=()"));
    expect(s.slice(start, s.indexOf("\nfi\n", start))).toContain("exit 0");
    // `--in` runs a repository's command with its env file, so nobody reads the file to run one.
    expect(s).toContain(`'run:app') in_repo '../app' '.env.local' "$@" ;;`);
    // `--up` starts what a pod's windows run, from the repository's own Procfile.
    expect(s).toMatch(
      /'up:app'\) up_repo '\.\.\/app' '\.env\.local' '[^']+' "\$@" ;;/,
    );
    expect(s.indexOf('if [ "$MODE" = run ]; then\n')).toBeLessThan(
      s.indexOf("to_install=()"),
    );
    // The HQ's own command, the siblings' skills and the pointer files of the folder above, before any Feature.
    const hq = s.indexOf("setup_hq\n");
    expect(hq).toBeGreaterThan(s.indexOf("clone_repo 'lib'"));
    expect(hq).toBeLessThan(s.indexOf("install_feature 'python'"));
    expect(s).toContain("hq_cmd hq skills sync ||");
    expect(s).toContain(
      'hq_cmd hq sandbox pointers --dir "$(dirname "$HQ_ROOT")" ||',
    );
    // What was left is said last, and only a failed setup is an error.
    const tail = s.slice(s.lastIndexOf("ready 'lib'"));
    expect(tail).toMatch(/log "left for later: \$\{LATER\[\*\]\}/);
    expect(tail).toMatch(/die "not set up: \$\{FAILED\[\*\]\}/);
    expect(tail.trim().endsWith("log 'done'")).toBe(true);
  });

  it("runs `env.computed` as a pod's runner does, only where the fleet grants it", () => {
    const app = JSON.parse(JSON.stringify(APP));
    app.customizations.orchestrator.env.computed = [
      { script: "make.sh", exports: ["TEMPLATE"] },
    ];
    setup({ app });
    expect(model().repos[0]!.computed).toEqual([]);
    expect(model().limits.join("\n")).toMatch(/TEMPLATE .*does not grant/);

    const fleet = path.join(hqDir, "factory.yml");
    fs.writeFileSync(
      fleet,
      fs
        .readFileSync(fleet, "utf8")
        .replace(
          /(acme\/app\n {4}ref: main\n)/,
          "$1    allow: { computed: true, computedEnv: [CHANNEL] }\n",
        ),
    );
    const s = renderSetupScript(model());
    expect(s).toContain(
      `computed_env "$DIR_0" 'make.sh' 'TEMPLATE' 'CHANNEL' || return 1`,
    );

    // The function itself: the granted variable reaches the script, no other does, and a name outside
    // the exports is refused.
    const fn = s.slice(
      s.indexOf("computed_env() {"),
      s.indexOf("run_hook() {"),
    );
    const run = (script: string) => {
      fs.writeFileSync(path.join(tmp, "make.sh"), script);
      return spawnSync(
        "bash",
        [
          "-c",
          `set -euo pipefail\nas_dev() { "$@"; }\nsq() { printf "'%s'" "$1"; }\n${fn}\ncomputed_env "${tmp}" make.sh TEMPLATE CHANNEL || echo "$WHY"`,
        ],
        {
          encoding: "utf8",
          env: { ...env, CHANNEL: "staging", OTHER_TOKEN: "no" },
        },
      ).stdout.trim();
    };
    expect(run('echo "TEMPLATE=t-$CHANNEL-${OTHER_TOKEN:-unseen}"')).toBe(
      "TEMPLATE='t-staging-unseen'",
    );
    expect(run("echo TEMPLATE=a; echo EXTRA=b")).toContain("EXTRA");
    expect(run("true")).toBe("make.sh did not print TEMPLATE");
  });

  it("holds the pinned pnpm of the base image and activates it through corepack, never by running npm", () => {
    setup();
    const m = model();
    const s = renderSetupScript(m);
    const dockerfile = fs.readFileSync(
      path.join(replicaRoot(), "images/base/Dockerfile"),
      "utf8",
    );
    expect(dockerfile).toContain(`ARG PNPM_VERSION=${m.pnpm}`);
    expect(s).toContain(`PNPM_VERSION='${m.pnpm}'`);
    expect(s).toContain('corepack prepare "pnpm@$PNPM_VERSION" --activate');
    // A pnpm of another version is not used: the Features' flags are the pinned one's.
    expect(s).toContain('[ "$have_pnpm" != "$PNPM_VERSION" ]');
    // npm runs once, for a repository whose own lockfile is npm's; it never installs a tool.
    expect(s.match(/^.*\bnpm\b.*$/gm)).toEqual([
      expect.stringContaining("package-lock.json) cmd=(npm ci "),
    ]);
    expect(s).not.toMatch(/\bnpx\b/);
  });

  it("leaves out Node, Postgres and the Features' folders when the fleet asks for none", () => {
    setup({ lib: { ...LIB, features: {} } });
    const s = renderSetupScript(model());
    expect(s).not.toContain("PNPM_VERSION");
    expect(s).not.toContain("setup_postgres");
    expect(s).not.toContain("unpack_features");
    expect(s).toContain("clone_repo 'lib'");
  });

  it("defines every function it calls (a name shellcheck would read as an external command)", () => {
    setup();
    const s = renderSetupScript(model());
    const defined = new Set(
      [...s.matchAll(/^\s*([a-z_0-9]+)\(\) \{/gm)].map((m) => m[1]),
    );
    const called = [
      ...s.matchAll(
        /(?:^|[;&|!] ?|\bif ! |\$\()\s*((?:pg|post_clone|env|run|write|clone|install|unpack|setup)_[a-z_0-9]*)\b/gm,
      ),
    ].map((m) => m[1]!);
    expect(called.length).toBeGreaterThan(8);
    // The PostgreSQL package's own commands are programs, not functions of the script.
    const programs = [
      "pg_conftool",
      "pg_ctlcluster",
      "pg_isready",
      "pg_lsclusters",
    ];
    expect(
      called.filter((n) => !defined.has(n) && !programs.includes(n)),
    ).toEqual([]);
  });

  it("says to shellcheck that the single-quoted hook runner is meant (older shellchecks flag it as SC2016)", () => {
    setup();
    const lines = renderSetupScript(model()).split("\n");
    const at = lines.findIndex((l) => l.includes("as_dev bash -c '"));
    expect(at).toBeGreaterThan(0);
    expect(lines[at - 1]?.trim()).toBe("# shellcheck disable=SC2016");
  });

  it("sets the role's password on every run, so a changed FACTORY_PG_PASSWORD reaches the role it already has", () => {
    setup();
    const s = renderSetupScript(model());
    const create = s.indexOf("CREATE ROLE %s");
    const alter = s.indexOf("ALTER ROLE %s WITH LOGIN PASSWORD");
    expect(create).toBeGreaterThan(0);
    expect(alter).toBeGreaterThan(create);
    // Outside the existence test, and by stdin: the password is never an argument.
    const between = s.slice(create, alter);
    expect(between).toMatch(/\n {2}fi\n/);
    expect(s.slice(alter, s.indexOf("\n", alter))).toMatch(
      /\| pg_sql >\/dev\/null/,
    );
  });

  it("names no private folder in what the engine carries: its own source, the part of the script it writes", () => {
    setup();
    const dir = path.join(__dirname, "..", "src", "runtime", "in-place");
    const own = fs
      .readdirSync(dir)
      .map((f) => fs.readFileSync(path.join(dir, f), "utf8"))
      .join("\n");
    // The embedded Feature scripts are the Features' own, carried as they are; the rest is ours.
    const written = renderSetupScript(model()).replace(
      /<<'HQ_EMBEDDED_FILE'\n[^]*?\nHQ_EMBEDDED_FILE\n/g,
      "",
    );
    // The folders the public copy leaves out, written as parts so this file does not name them.
    for (const leak of ["docs/plan", "docs/operator", ".local"].map(
      (d) => `${d}/`,
    )) {
      expect(own).not.toContain(leak);
      expect(written).not.toContain(leak);
    }
  });

  it("is a script bash parses", () => {
    setup();
    const file = path.join(tmp, "setup.sh");
    fs.writeFileSync(file, renderSetupScript(model()));
    const r = spawnSync("bash", ["-n", file], { encoding: "utf8" });
    expect({ status: r.status, err: r.stderr }).toEqual({ status: 0, err: "" });
  });

  const shellcheck = spawnSync("shellcheck", ["--version"]).status === 0;
  (shellcheck ? it : it.skip)("passes shellcheck", () => {
    setup();
    const file = path.join(tmp, "setup.sh");
    fs.writeFileSync(file, renderSetupScript(model()));
    const r = spawnSync("shellcheck", ["--shell=bash", file], {
      encoding: "utf8",
    });
    expect({ status: r.status, out: r.stdout }).toEqual({ status: 0, out: "" });
  });

  it("refuses to run as itself without root and without a way to get it", () => {
    setup();
    const file = path.join(tmp, "setup.sh");
    fs.writeFileSync(file, renderSetupScript(model()));
    if (process.getuid?.() === 0) return;
    // A PATH with `id` and nothing else: a machine's own `sudo` (a CI runner has one) is no way to get root here.
    const bin = path.join(tmp, "bin");
    fs.mkdirSync(bin);
    fs.symlinkSync(
      fs.existsSync("/usr/bin/id") ? "/usr/bin/id" : "/bin/id",
      path.join(bin, "id"),
    );
    const r = spawnSync("/bin/bash", [file, hq], {
      encoding: "utf8",
      env: { PATH: bin },
    });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("run this as root");
  });
});

const CREDS = {
  name: "svc",
  image: "acme/svc",
  forwardPorts: [3000],
  portsAttributes: { "3000": { label: "web" } },
  customizations: {
    orchestrator: {
      ports: { web: { auth: "none" } },
      env: {
        file: ".env.local",
        secrets: ["HOST_API_KEY", "SHARED_LICENCE"],
        optionalSecrets: ["MAYBE_HOST_KEY"],
        minted: ["HMAC_KEY"],
      },
      egress: {
        proxy: {
          secrets: [
            {
              name: "HOST_API_KEY",
              hosts: ["api.example.com"],
              headers: ["x-api-key"],
            },
            { name: "MAYBE_HOST_KEY", hosts: ["maybe.example.com"] },
          ],
        },
      },
    },
  },
};

maybe("the credentials of a repository", () => {
  it("holds a credential for another host as a token, a secret of its own services as a made value, and reads only the rest from the environment", () => {
    setup({ svc: CREDS });
    const svc = model().repos[0]!;
    expect(svc.secrets).toEqual(["SHARED_LICENCE"]);
    expect(svc.optionalSecrets).toEqual([]);
    expect(svc.minted).toEqual(["HMAC_KEY"]);
    expect(svc.swapped).toEqual([
      {
        name: "HOST_API_KEY",
        token: egressToken("sandbox-svc", "HOST_API_KEY"),
        hosts: ["api.example.com"],
        headers: ["x-api-key"],
      },
      {
        name: "MAYBE_HOST_KEY",
        token: egressToken("sandbox-svc", "MAYBE_HOST_KEY"),
        hosts: ["maybe.example.com"],
        headers: [],
      },
    ]);
  });

  it("never asks the environment for a credential the proxy swaps, so the repository is not left for later for want of one", () => {
    setup({ svc: CREDS });
    const script = renderSetupScript(model());
    expect(script).toContain(`ready 'svc' "$DIR_0" 'SHARED_LICENCE'`);
    expect(script).not.toContain("${HOST_API_KEY");
    expect(script).not.toContain("${MAYBE_HOST_KEY");
    expect(script).toContain(
      `printf '%s=%s\\n' 'HOST_API_KEY' "$(sq '${egressToken("sandbox-svc", "HOST_API_KEY")}')"`,
    );
    expect(script).toContain(
      `printf '%s=%s\\n' 'HMAC_KEY' "$(sq "$(minted_value 'svc' 'HMAC_KEY')")"`,
    );
  });

  it("says what a sandbox does not do about the proxy: the allow list is not enforced and the values are the platform's", () => {
    setup({ svc: CREDS });
    const limits = model().limits.join("\n");
    expect(limits).toMatch(
      /svc: the allow list of its `egress` block is not enforced/,
    );
    expect(limits).toMatch(
      /HOST_API_KEY, MAYBE_HOST_KEY are held by the platform's proxy/,
    );
  });

  it("a repository that turned its proxy off holds the real value, as in a pod", () => {
    const off = JSON.parse(JSON.stringify(CREDS)) as typeof CREDS;
    off.customizations.orchestrator.egress.proxy = {
      enabled: false,
      secrets: CREDS.customizations.orchestrator.egress.proxy.secrets,
    } as never;
    setup({ svc: off });
    const svc = model().repos[0]!;
    expect(svc.swapped).toEqual([]);
    expect(svc.secrets).toEqual(["HOST_API_KEY", "SHARED_LICENCE"]);
  });

  it("makes a minted value once and keeps it: a second run writes the same one, 0600 in a 0700 folder", () => {
    setup({ svc: CREDS });
    const script = renderSetupScript(model());
    const fn = /^minted_value\(\) \{.*?^\}$/ms.exec(script)?.[0];
    expect(fn).toBeDefined();
    const state = path.join(tmp, "state");
    const call = () =>
      spawnSync(
        "bash",
        [
          "-c",
          `set -euo pipefail\nSTATE_DIR=${state}\n${fn}\nminted_value svc HMAC_KEY`,
        ],
        { encoding: "utf8" },
      );
    const first = call();
    expect(first.status).toBe(0);
    expect(first.stdout).toMatch(/^[A-Za-z0-9_-]{32}$/);
    expect(call().stdout).toBe(first.stdout);
    const file = path.join(state, "minted", "svc", "HMAC_KEY");
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(fs.statSync(path.dirname(file)).mode & 0o777).toBe(0o700);
    // Another name, or another repository, is another value.
    const other = spawnSync(
      "bash",
      [
        "-c",
        `set -euo pipefail\nSTATE_DIR=${state}\n${fn}\nminted_value svc OTHER`,
      ],
      { encoding: "utf8" },
    );
    expect(other.stdout).not.toBe(first.stdout);
  });

  it("deepens the HQ's checkout (the HQ's own checks read its history and tags) and installs ssh-keygen", () => {
    setup();
    const script = renderSetupScript(model());
    expect(script).toContain("need ssh-keygen openssh-client");
    expect(script).toContain("rev-parse --is-shallow-repository");
    expect(script).toContain("fetch --unshallow --tags");
    // Before the HQ's dependencies are installed and its command run.
    expect(script.indexOf("deepen_hq\n")).toBeLessThan(
      script.indexOf("hq_cmd install"),
    );
  });
});

describe("a repository's processes in a sandbox", () => {
  /** The script's own functions, run on a repository of two processes with no service and no root. */
  function processes() {
    setup();
    const script = renderSetupScript(model());
    const fn = (name: string) => {
      const text = new RegExp(`^${name}\\(\\) \\{.*?^\\}$`, "ms").exec(
        script,
      )?.[0];
      if (!text) throw new Error(`no function ${name}`);
      return text;
    };
    const line = (start: string) =>
      script.split("\n").find((l) => l.startsWith(start))!;
    const app = path.join(tmp, "app");
    const state = path.join(tmp, "state");
    fs.writeFileSync(path.join(app, ".env.local"), "GREETING='hello'\n");
    fs.writeFileSync(
      path.join(app, "Procfile.dev"),
      'web: exec sleep 60\nworker: echo "$GREETING"; sleep 60 & wait\n',
    );
    const head = [
      "set -euo pipefail",
      `STATE_DIR=${state}; HQ_ROOT=${hq}; DEV_USER=root; IN_REPO=app; WARNINGS=(); ERROR=""`,
      ...["log()", "warn()", "die()", "repo_dir()", "spawn()"].map(line),
      ...[
        "proc_pid",
        "running_procs",
        "down_repo",
        "warn_of_procs",
        "up_repo",
      ].map(fn),
    ].join("\n");
    const call = (body: string) => {
      const r = spawnSync("bash", ["-c", `${head}\n${body}`], {
        encoding: "utf8",
        timeout: 20_000,
      });
      return { code: r.status, out: r.stdout, err: r.stderr };
    };
    const upLine = (...a: string[]) =>
      `up_repo ../app .env.local Procfile.dev ${a.join(" ")}`;
    const up = (...a: string[]) => call(upLine(...a));
    const down = (...a: string[]) => call(`down_repo ../app ${a.join(" ")}`);
    const pid = (name: string) =>
      Number(
        fs.readFileSync(path.join(state, "procs", `app-${name}.pid`), "utf8"),
      );
    return { call, up, upLine, down, pid, state };
  }
  // The pid is checked in /proc, as on every sandbox the script runs in.
  const onLinux = process.platform === "linux" ? it : it.skip;
  const alive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };

  onLinux("starts them all, all but one or the named, and stops them", () => {
    const p = processes();
    try {
      expect(p.up("--but", "web").out).toMatch(
        /web: not started[^]*worker: started/,
      );
      expect(p.up().out).toMatch(/web: started[^]*worker: already running/);
      const [web, worker] = [p.pid("web"), p.pid("worker")];
      expect(alive(web) && alive(worker)).toBe(true);
      expect(p.up("nothing").err).toContain("has no process nothing");
      expect(p.up("--but").err).toContain("--but names a process");
      expect(p.down("web").out).toContain("web: stopped");
      expect(alive(web)).toBe(false);
      expect(p.down().out).toBe("==> worker: stopped\n");
      expect(alive(worker)).toBe(false);
      expect(p.down().out).toContain("nothing that --up started is running");
    } finally {
      p.down();
    }
  });

  onLinux("finds a process it started a moment ago, on a slow machine", () => {
    const p = processes();
    // The program that names the process takes a while to start.
    const slow = path.join(tmp, "slow");
    fs.mkdirSync(slow);
    fs.writeFileSync(
      path.join(slow, "env"),
      '#!/bin/bash\nsleep 0.5\nexec /usr/bin/env "$@"\n',
      { mode: 0o755 },
    );
    try {
      const up = p.upLine("web");
      expect(p.call(`PATH=${slow}:$PATH; ${up}; ${up}`).out).toMatch(
        /web: started[^]*web: already running/,
      );
    } finally {
      p.down();
    }
  });

  onLinux(
    "takes no other program for one of them: a pid from before a snapshot is neither running nor stopped",
    () => {
      const p = processes();
      fs.mkdirSync(path.join(p.state, "procs"), { recursive: true });
      fs.writeFileSync(
        path.join(p.state, "procs", "app-web.pid"),
        `${process.pid}\n`,
      );
      expect(p.down("web").out).toContain("web: not running");
      expect(alive(process.pid)).toBe(true);
      try {
        expect(p.up("web").out).toContain("web: started");
      } finally {
        p.down();
      }
    },
  );

  onLinux(
    "warns before a test lane when some are up, and before nothing else",
    () => {
      const p = processes();
      const say = (command: string) =>
        p.call(`warn_of_procs "$(repo_dir ../app)" ${command}`);
      expect(say("pnpm run test:e2e").err).toBe("");
      try {
        p.up("web");
        expect(say("pnpm run test:e2e").err).toMatch(
          /^warning: app: --up has these running: web\. .*--down app$/m,
        );
        expect(say("psql").err).toBe("");
      } finally {
        p.down();
      }
    },
  );

  it("leaves the server to the agent in Antigravity's terminal, and has a name for a repository with no default port", () => {
    setup();
    const { terminals } = JSON.parse(antigravityEnvironment(model())) as {
      terminals: { name: string; command: string }[];
    };
    const m = model();
    for (const t of terminals) {
      const server = m.repos.find((r) => r.name === t.name)?.server;
      expect(t.command).toBe(
        `bash .hq/sandbox-setup.sh --up ${t.name}${server ? ` --but ${server}` : ""}`,
      );
    }
    expect(terminals.some((t) => t.command.includes("--but"))).toBe(true);
  });
});

describe("the record of a run", () => {
  it("says which text of the script ran, by whom, and how far it is while it runs", () => {
    setup();
    const script = renderSetupScript(model());
    const state = path.join(tmp, "state");
    fs.mkdirSync(state);
    const file = path.join(tmp, "run.sh");
    const from = script.indexOf("REPOS=()");
    const to = script.indexOf("# One run at a time");
    fs.writeFileSync(
      file,
      [
        "set -euo pipefail",
        `STATE_DIR=${state}; STARTED=now`,
        script.slice(from, to),
        /^ {2}if .*SCRIPT_SUM=.*$/m.exec(script)![0],
        "mark one; mark two",
      ].join("\n"),
    );
    const r = spawnSync("bash", [file], { encoding: "utf8" });
    expect(r.stderr).toBe("");
    const record = JSON.parse(
      fs.readFileSync(path.join(state, "last.json"), "utf8"),
    ) as Record<string, unknown>;
    expect(record).toMatchObject({
      version: 1,
      status: "running",
      pid: r.pid,
      script: createHash("sha256").update(fs.readFileSync(file)).digest("hex"),
    });
    expect(Object.keys(record.steps as object)).toEqual(["one", "two"]);
  });
});

describe("where the script goes on each platform", () => {
  it("is told for Claude Code, Codex and GitHub Actions, in words", () => {
    expect([...SANDBOX_PLATFORMS]).toEqual([
      "claude-code",
      "codex",
      "antigravity",
      "github-actions",
    ]);
    const text = SANDBOX_PLATFORMS.map((p) => platformGuidance(p).join("\n"));
    expect(text[0]).toMatch(/Claude Code[^]*setup script/);
    expect(text[1]).toMatch(
      /Codex[^]*Install script[^]*Start skill[^]*--start/,
    );
    expect(text[2]).toMatch(/Antigravity[^]*\.agents\/environment\.json/);
    expect(text[3]).toMatch(/GitHub Actions[^]*run:/);
    for (const t of text) expect(t).toContain(".hq/sandbox-setup.sh");
  });

  it("keeps the script itself agent-agnostic: no platform's variable decides what it does", () => {
    // Platforms get helpers around the script (guidance, a hook, a file of theirs); the script is one.
    for (const file of ["render.ts", "parts.ts", "model.ts"]) {
      const source = fs.readFileSync(
        path.join(__dirname, "..", "src", "runtime", "in-place", file),
        "utf8",
      );
      expect(source).not.toMatch(/\b(CLAUDE_CODE_\w+|CLAUDECODE|CODEX_\w+)/);
    }
  });

  it("names the file it was given, not a default, when there is one", () => {
    expect(platformGuidance("codex", "tools/box.sh").join("\n")).toContain(
      "tools/box.sh",
    );
  });
});

maybe("`sandbox setup`", () => {
  it("prints the script alone on stdout and the limits and the platforms on stderr", async () => {
    setup();
    const r = await cli(
      "sandbox",
      "setup",
      "--fleet",
      path.join(hqDir, "factory.yml"),
    );
    expect(r.code).toBe(0);
    expect(r.out.startsWith("#!/usr/bin/env bash\n")).toBe(true);
    expect(r.out).toContain("clone_repo 'app'");
    expect(r.err).toMatch(/This sandbox is set up in place/);
    expect(r.err).toMatch(/no isolation between the repositories/);
    for (const p of ["Claude Code", "Codex", "GitHub Actions"])
      expect(r.err).toContain(p);
    expect(r.err).not.toContain("#!/usr/bin/env bash");
  });

  it("writes --out as an executable file and says where, and writes nothing else", async () => {
    setup();
    const out = path.join(tmp, "out", "sandbox-setup.sh");
    const before = fs.readdirSync(tmp).sort();
    const r = await cli(
      "sandbox",
      "setup",
      "--fleet",
      path.join(hqDir, "factory.yml"),
      "--out",
      out,
    );
    expect(r.code).toBe(0);
    expect(r.out).toContain(`wrote ${out}`);
    expect(r.out).toContain("no isolation between the repositories");
    expect(r.out).toContain(out);
    expect(fs.statSync(out).mode & 0o111).not.toBe(0);
    expect(fs.readFileSync(out, "utf8")).toMatch(/^#!\/usr\/bin\/env bash\n/);
    expect(fs.readdirSync(tmp).sort()).toEqual([...before, "out"].sort());
  });

  it("answers one platform with --platform, and refuses another name", async () => {
    setup();
    const fleet = path.join(hqDir, "factory.yml");
    const one = await cli(
      "sandbox",
      "setup",
      "--fleet",
      fleet,
      "--platform",
      "codex",
    );
    expect(one.err).toContain("Codex cloud");
    expect(one.err).not.toContain("GitHub Actions:");
    const bad = await cli(
      "sandbox",
      "setup",
      "--fleet",
      fleet,
      "--platform",
      "vim",
    );
    expect(bad.code).toBe(2);
    expect(bad.err).toMatch(
      /--platform is one of claude-code, codex, antigravity, github-actions/,
    );
  });

  it("lists the hosts to allow and the secrets the platform holds, and writes Antigravity's own file", async () => {
    setup();
    const fleet = path.join(hqDir, "factory.yml");
    const adapter = path.join(tmp, "environment.json");
    const r = await cli(
      "sandbox",
      "setup",
      "--fleet",
      fleet,
      "--platform",
      "antigravity",
      "--out",
      adapter,
      "--json",
    );
    expect(r.code).toBe(0);
    const j = JSON.parse(r.out);
    const hosts = (j.hosts as { host: string; why: string[] }[]).map(
      (h) => h.host,
    );
    // The package archive and npm, always; the list is sorted and each name is said once.
    expect(hosts).toEqual(
      expect.arrayContaining(["archive.ubuntu.com", "registry.npmjs.org"]),
    );
    expect(hosts).toEqual([...new Set(hosts)].sort());
    // The file Antigravity reads, not the script.
    const file = JSON.parse(fs.readFileSync(adapter, "utf8"));
    expect(file.install).toBe("bash .hq/sandbox-setup.sh");
    expect(file.terminals).toContainEqual({
      name: "app",
      command: "bash .hq/sandbox-setup.sh --up app --but web",
    });
    expect(j.adapters[".agents/environment.json"]).toBe(
      fs.readFileSync(adapter, "utf8"),
    );
  });

  it("answers --json with the script, the limits and the guidance", async () => {
    setup();
    const r = await cli(
      "sandbox",
      "setup",
      "--fleet",
      path.join(hqDir, "factory.yml"),
      "--json",
    );
    expect(r.code).toBe(0);
    const j = JSON.parse(r.out) as {
      script: string;
      repositories: string[];
      features: { name: string }[];
      limits: string[];
      platforms: Record<string, string[]>;
    };
    expect(j.repositories).toEqual(["app", "lib"]);
    expect(j.features.map((f) => f.name)).toEqual(["python", "tsx"]);
    expect(Object.keys(j.platforms)).toEqual([...SANDBOX_PLATFORMS]);
    expect(j.script).toMatch(/^#!\/usr\/bin\/env bash/);
    expect(j.limits.length).toBeGreaterThan(3);
  });

  it("is exit 1 with the reason when a repository is not checked out", async () => {
    setup();
    fs.rmSync(path.join(tmp, "lib"), { recursive: true });
    const r = await cli(
      "sandbox",
      "setup",
      "--fleet",
      path.join(hqDir, "factory.yml"),
    );
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/lib is not checked out next to the HQ/);
    expect(r.out).toBe("");
  });

  it("is exit 2 with one line when there is no fleet file", async () => {
    const r = await cli(
      "sandbox",
      "setup",
      "--fleet",
      path.join(tmp, "nope", "factory.yml"),
    );
    expect(r.code).toBe(2);
    expect(r.out).toBe("");
  });

  it("takes the group alone as a usage error that names the verb", async () => {
    const r = await cli("sandbox");
    expect(r.code).toBe(2);
    expect(r.err).toMatch(/sandbox takes one of/);
  });
});

maybe("`sandbox pointers`", () => {
  const fleet = () => path.join(hqDir, "factory.yml");
  const read = (rel: string) => fs.readFileSync(path.join(tmp, rel), "utf8");

  it("writes the files that point every tool at the HQ, from the HQ's own hooks and skills", async () => {
    setup();
    fs.mkdirSync(path.join(hq, ".claude", "hooks"), { recursive: true });
    fs.writeFileSync(
      path.join(hq, ".claude", "settings.json"),
      JSON.stringify({
        permissions: {
          additionalDirectories: ["../"],
          deny: ["Read(**/.env)"],
        },
        hooks: {
          PreToolUse: [
            {
              matcher: "Bash",
              hooks: [
                {
                  type: "command",
                  command: 'node "$CLAUDE_PROJECT_DIR/.claude/hooks/block.mjs"',
                },
              ],
            },
          ],
        },
      }),
    );
    fs.mkdirSync(path.join(hq, ".agents", "skills", "setup"), {
      recursive: true,
    });
    fs.symlinkSync(
      path.join("..", ".agents", "skills"),
      path.join(hq, ".claude", "skills"),
    );
    const r = await cli(
      "sandbox",
      "pointers",
      "--fleet",
      fleet(),
      "--dir",
      tmp,
    );
    expect(r.code).toBe(0);
    expect(r.out).toContain(
      `pointers in ${tmp}: the HQ is ./hq (5 written, 0 kept, 0 skipped)`,
    );
    expect(read("AGENTS.md")).toContain("The HQ is `./hq`");
    expect(read("AGENTS.md")).toContain("node hq/packages/hq/bin/hq.mjs ready");
    expect(read("CLAUDE.md")).toBe(
      "@AGENTS.md\n@hq/AGENTS.md\n\n<!-- written by `hq sandbox pointers`; the HQ is ./hq -->\n",
    );
    expect(JSON.parse(read(".gemini/settings.json"))).toEqual({
      context: { fileName: ["AGENTS.md"] },
    });
    expect(JSON.parse(read(".claude/settings.json"))).toEqual({
      permissions: { deny: ["Read(**/.env)"] },
      hooks: {
        PreToolUse: [
          {
            matcher: "Bash",
            hooks: [
              {
                type: "command",
                command:
                  'node "$CLAUDE_PROJECT_DIR/hq/.claude/hooks/block.mjs"',
              },
            ],
          },
        ],
      },
    });
    expect(fs.readlinkSync(path.join(tmp, ".claude", "skills"))).toBe(
      path.join("..", "hq", ".claude", "skills"),
    );
    expect(fs.realpathSync(path.join(tmp, ".claude", "skills"))).toBe(
      path.join(hq, ".agents", "skills"),
    );
    const marker = JSON.parse(read(".hq-pointers.json"));
    expect(marker.hq).toBe("hq");
    expect(Object.keys(marker.files).sort()).toEqual(
      [
        ".claude/settings.json",
        ".claude/skills",
        ".gemini/settings.json",
        "AGENTS.md",
        "CLAUDE.md",
      ].sort(),
    );
    // A second run keeps every file.
    const again = await cli(
      "sandbox",
      "pointers",
      "--fleet",
      fleet(),
      "--dir",
      tmp,
    );
    expect(again.out).toContain("(0 written, 5 kept, 0 skipped)");
    // The HQ's hooks change: the file this verb wrote is rewritten.
    fs.writeFileSync(
      path.join(hq, ".claude", "settings.json"),
      JSON.stringify({ hooks: {} }),
    );
    const changed = await cli(
      "sandbox",
      "pointers",
      "--fleet",
      fleet(),
      "--dir",
      tmp,
    );
    expect(changed.out).toContain("(1 written, 4 kept, 0 skipped)");
    expect(JSON.parse(read(".claude/settings.json"))).toEqual({ hooks: {} });
  });

  it("never writes over a person's own file, and --dry-run writes nothing", async () => {
    setup();
    fs.writeFileSync(path.join(tmp, "AGENTS.md"), "# Mine\n");
    const dry = await cli(
      "sandbox",
      "pointers",
      "--fleet",
      fleet(),
      "--dir",
      tmp,
      "--dry-run",
    );
    expect(dry.code).toBe(0);
    expect(dry.out).toMatch(/would write .*CLAUDE\.md/);
    expect(dry.out).toMatch(
      /skipped: AGENTS\.md is there and is not what this verb wrote/,
    );
    expect(fs.existsSync(path.join(tmp, "CLAUDE.md"))).toBe(false);
    const r = await cli(
      "sandbox",
      "pointers",
      "--fleet",
      fleet(),
      "--dir",
      tmp,
    );
    expect(r.code).toBe(0);
    expect(read("AGENTS.md")).toBe("# Mine\n");
    expect(fs.existsSync(path.join(tmp, "CLAUDE.md"))).toBe(true);
    expect(
      JSON.parse(read(".hq-pointers.json")).files["AGENTS.md"],
    ).toBeUndefined();
    // A person then edits a file this verb wrote: it becomes theirs.
    fs.appendFileSync(path.join(tmp, "CLAUDE.md"), "my line\n");
    const after = await cli(
      "sandbox",
      "pointers",
      "--fleet",
      fleet(),
      "--dir",
      tmp,
    );
    expect(after.out).toMatch(
      /skipped: CLAUDE\.md is there and is not what this verb wrote/,
    );
    expect(read("CLAUDE.md")).toContain("my line");
  });

  it("writes nothing in the HQ's own folder, and refuses a folder that does not hold the HQ", async () => {
    setup();
    const own = await cli(
      "sandbox",
      "pointers",
      "--fleet",
      fleet(),
      "--dir",
      hq,
    );
    expect(own.code).toBe(0);
    expect(own.err).toMatch(/nothing to write: .* is the HQ's own folder/);
    expect(fs.existsSync(path.join(hq, ".hq-pointers.json"))).toBe(false);
    const other = path.join(tmp, "elsewhere");
    fs.mkdirSync(other);
    const bad = await cli(
      "sandbox",
      "pointers",
      "--fleet",
      fleet(),
      "--dir",
      other,
    );
    expect(bad.code).toBe(2);
    expect(bad.err).toMatch(/does not hold the HQ's checkout/);
    const none = await cli("sandbox", "pointers", "--fleet", fleet());
    expect(none.code).toBe(2);
    expect(none.err).toMatch(/needs --dir/);
  });
});

describe("the runtime seam", () => {
  it("says what `in-place` is, and how the verb makes it", () => {
    expect(runtimeOf({ runtime: "in-place" }).notBuilt).toMatch(
      /hq sandbox setup/,
    );
  });
});
