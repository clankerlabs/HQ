import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { isDeepStrictEqual } from "node:util";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { git, tempDir, assertParts } from "@clankerlabs/common/testing";
import { egressToken } from "../src/container/egress.ts";
import { replicaRoot } from "../src/replica/replica.ts";
import { FEATURE_NAMES } from "../src/features/catalog.ts";
import { runtimeOf } from "../src/runtime/index.ts";
import { IN_PLACE_FEATURES } from "../src/runtime/in-place/features.ts";
import { buildInPlaceModel } from "../src/runtime/in-place/model.ts";
import {
  antigravityEnvironment,
  platformGuidance,
  renderSetupScript,
  SANDBOX_PLATFORMS,
} from "../src/runtime/in-place/render.ts";
import { hqRepoDir } from "../src/fleet/hq.ts";
import { selectTargets, loadHqFleet } from "../src/fleet/list.ts";
import { runCli } from "./helpers/io.ts";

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
  import.meta.dirname,
  "fixtures",
  "manifests",
  "hosts",
  "acme-hel1.yml",
);

let tmp: string;
let hq: string;
let hqDir: string;
let env: NodeJS.ProcessEnv;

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

beforeEach(() => {
  tmp = fs.realpathSync(tempDir("in-place-"));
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
    assert.deepEqual(
      Object.keys(IN_PLACE_FEATURES).sort(),
      [...FEATURE_NAMES].sort(),
    );
  });

  it("names a reason for every Feature it skips", () => {
    for (const how of Object.values(IN_PLACE_FEATURES))
      if (how.how === "skip") assert.match(how.why, /.{20}/);
  });

  it("says a Feature needs pnpm exactly when its install script runs it", () => {
    for (const [name, how] of Object.entries(IN_PLACE_FEATURES)) {
      if (how.how !== "install") continue;
      const script = fs.readFileSync(
        path.join(replicaRoot(), "images/features/src", name, "install.sh"),
        "utf8",
      );
      assert.deepEqual(
        { name, pnpm: /\bpnpm add\b/.test(script) },
        {
          name,
          pnpm: "node" in how,
        },
      );
    }
  });

  it("runs no Feature that a container runtime or a published port would have to serve", () => {
    for (const name of ["inner-docker", "mosh", "tailscale", "preview-browser"])
      assert.equal(
        IN_PLACE_FEATURES[name as keyof typeof IN_PLACE_FEATURES].how,
        "skip",
      );
  });
});

maybe("the in-place model of a fleet", () => {
  it("reads the Features, the services, the env and the hooks of each repository", () => {
    setup();
    const m = model();
    assert.deepEqual(
      m.repos.map((r) => [r.name, r.path]),
      [
        ["app", "../app"],
        ["lib", "../lib"],
      ],
    );
    // tsx is asked by both, with the same options: one install.
    assert.deepEqual(
      m.steps.map((s) => [s.name, s.words, s.usedBy]),
      [
        ["python", [], ["app"]],
        ["tsx", ["version=4.20.6"], ["app", "lib"]],
      ],
    );
    assert.deepEqual(m.skipped.map((s) => s.feature).sort(), [
      "inner-docker",
      "mosh",
    ]);
    assertParts(m.postgres, {
      port: 5432,
      databases: ["app_dev", "app_test"],
    });
    assert.equal(m.postgres!.databases.length, 2);
    const app = m.repos[0]!;
    assert.equal(app.envFile, ".env.local");
    assert.deepEqual(app.secrets, ["API_TOKEN"]);
    assert.deepEqual(app.optionalSecrets, ["MAYBE_TOKEN"]);
    assert.deepEqual(
      app.hooks.postClone.map((h) => h.run),
      ["echo post-clone-ran"],
    );
    assert.deepEqual(
      app.hooks.provision.map((h) => [h.name, h.fatal]),
      [
        ["migrate", true],
        ["may fail", false],
      ],
    );
    assert.deepEqual(app.postgresExports, [
      ["DATABASE_URL", "app_dev"],
      ["TEST_DATABASE_URL", "app_test"],
    ]);
    assert.equal(m.node, true);
    assert.match(m.pnpm, /^\d+\.\d+\.\d+$/);
  });

  it("lists what it does not do: the standing limits, the skipped Features and what a repository declares", () => {
    setup();
    const limits = model().limits.join("\n");
    assert.match(limits, /no isolation between the repositories/);
    assert.match(limits, /no egress proxy of ours/);
    assert.match(limits, /one person/);
    assert.match(limits, /inner-docker is not installed/);
    assert.match(limits, /mosh is not installed/);
    // A value only a pod has (its user's) is said; a port's hostname is that port on loopback.
    assert.match(limits, /OWNER, ACCOUNT|ACCOUNT, OWNER/);
    assert.doesNotMatch(limits, /PUBLIC_URL/);
    assert.ok(
      model().repos[0]!.env.some((x) =>
        isDeepStrictEqual(x, ["PUBLIC_URL", "http://localhost:3000"]),
      ),
    );
    // A redis the repository declares is started here, so it is no limit.
    assert.doesNotMatch(limits, /services\.redis/);
  });

  it("does the same for two repositories that name the same Feature with different options: refused, naming both", () => {
    setup({
      app: APP,
      lib: {
        ...LIB,
        features: { "ghcr.io/acme/features/tsx": { version: "4.20.5" } },
      },
    });
    assert.throws(() => model(), {
      message:
        /lib asks for tsx with `version=4\.20\.5` and app with `version=4\.20\.6`/,
    });
  });

  it("refuses a repository that is not checked out, and says how to fetch it", () => {
    setup();
    fs.rmSync(path.join(tmp, "lib"), { recursive: true });
    assert.throws(() => model(), {
      message:
        /lib is not checked out next to the HQ: run `hq fleet clone` first/,
    });
  });

  it("clones a repository that has no dev-container file and does nothing else for it", () => {
    setup({ app: APP, plain: null });
    const m = model();
    const plain = m.repos.find((r) => r.name === "plain")!;
    assert.ok(!("envFile" in plain));
    assert.deepEqual(plain.hooks, { postClone: [], provision: [] });
    assert.match(
      m.limits.join("\n"),
      /plain: no \.devcontainer\/devcontainer\.json/,
    );
  });

  it("refuses an env name a shell would read as more than a name", () => {
    const bad = JSON.parse(JSON.stringify(APP));
    bad.customizations.orchestrator.env.secrets = ["API_TOKEN; rm -rf /"];
    setup({ app: bad });
    assert.throws(() => model(), {
      message: /environment variable names are UPPER_SNAKE_CASE/,
    });
  });
});

maybe("the setup script", () => {
  const SECRET_VALUE = "s3cr3t-value-never-in-the-script";

  it("is the same text every time it is rendered from the same fleet", () => {
    setup();
    assert.equal(renderSetupScript(model()), renderSetupScript(model()));
  });

  it("clones, installs the Features it keeps, starts Postgres, writes the env file and runs the hooks, in that order", () => {
    setup();
    const s = renderSetupScript(model());
    const at = (needle: string) => {
      const i = s.indexOf(needle);
      assert.deepEqual({ needle, found: i >= 0 }, { needle, found: true });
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
    assert.deepEqual(
      order,
      [...order].sort((a, b) => a - b),
    );
    assert.match(s, /install_feature 'tsx' '[0-9a-f]{12}' 'version=4\.20\.6'/);
    assert.match(
      s,
      /run_hook 'app' "\$DIR_0" "\$ENV_0" false 'may fail' 'false'/,
    );
    // A skipped Feature is said, not run.
    assert.match(s, /log 'feature mosh: skipped, /);
    assert.doesNotMatch(s, /install_feature 'mosh'/);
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
      assert.ok(
        s.includes(`cat > "$FEATURES_DIR/${f}" <<'HQ_EMBEDDED_FILE'`),
        s,
      );
    assert.ok(!s.includes("src/mosh/"), s);
    assert.ok(
      s.includes(
        fs
          .readFileSync(
            path.join(replicaRoot(), "images/features/src/tsx/install.sh"),
            "utf8",
          )
          .trimEnd(),
      ),
      s,
    );
  });

  it("reads secrets by name from the environment and holds no value", () => {
    setup();
    const s = renderSetupScript(model());
    assert.ok(s.includes(`ready 'app' "$DIR_0" 'API_TOKEN'`), s);
    assert.match(s, /\$\{missing\[\*\]\}/);
    assert.ok(
      s.includes(`printf '%s=%s\\n' 'API_TOKEN' "$(sq "\${API_TOKEN}")"`),
      s,
    );
    // The optional one is written only when the sandbox holds it.
    assert.ok(s.includes(`if [ -n "\${MAYBE_TOKEN:-}" ]; then printf`), s);
    assert.ok(!s.includes(SECRET_VALUE), s);
    // The env file is 0600 and rewritten only when its content changed.
    assert.ok(s.includes("cmp -s"), s);
    assert.ok(s.includes("install -D -m 0600"), s);
    // A literal value is written quoted, whatever it holds.
    assert.ok(s.includes(`"$(sq 'it'\\''s "quoted"')"`), s);
  });

  it("sets up each repository on its own: one not ready is left for later, one that fails is named, and neither stops the next", () => {
    setup();
    const s = renderSetupScript(model());
    // The HQ is the folder the script is in, unless told; a repository is checked right before its own setup.
    assert.ok(s.includes('[ -f "$(dirname "$0")/factory.yml" ]'), s);
    assert.ok(s.includes("if ready 'app' \"$DIR_0\" 'API_TOKEN'; then"), s);
    assert.ok(
      s.includes(
        "if setup_0; then note 'app' ok ''; else FAILED+=('app'); note 'app' failed \"$WHY\"; fi",
      ),
      s,
    );
    assert.ok(s.includes("if ready 'lib' \"$DIR_1\"; then"), s);
    // A clone that fails, a fatal hook that fails: said, never the end of the script.
    assert.doesNotMatch(s, /die "these are read from the environment/);
    assert.match(
      s,
      /if ! as_dev env GIT_TERMINAL_PROMPT=0 git clone .*; then warn/,
    );
    assert.match(s, /true 'migrate' 'echo migrating .*' \|\| return 1$/m);
    assert.match(
      s,
      /if \[ "\$4" = true \]; then WHY=.*; printf 'error: %s\\n' .*; return 1; fi/,
    );
    // The dependencies come from the lockfile before any hook of the repository, and a hook that leaves a
    // link leading nowhere (a link into an image) is a failure, not a success.
    const setup0 = s.slice(
      s.indexOf("setup_0() {"),
      s.indexOf("if ready 'app'"),
    );
    assert.ok(setup0.indexOf("install_deps 'app'") > 0);
    assert.ok(
      setup0.indexOf("install_deps 'app'") < setup0.indexOf("post_clone_0"),
    );
    assert.ok(
      s.includes('links_resolve \'app\' "$DIR_0" "$before" || return 1'),
      s,
    );
    assert.ok(
      s.includes(
        "pnpm install --frozen-lockfile --config.confirmModulesPurge=false",
      ),
      s,
    );
    // `--start` starts the services again and stops there, before anything is installed.
    const start = s.indexOf('if [ "$MODE" = start ]; then');
    assert.ok(start > 0);
    assert.ok(start < s.indexOf("to_install=()"));
    assert.ok(s.slice(start, s.indexOf("\nfi\n", start)).includes("exit 0"));
    // `--in` runs a repository's command with its env file, so nobody reads the file to run one.
    assert.ok(
      s.includes(`'run:app') in_repo '../app' '.env.local' "$@" ;;`),
      s,
    );
    // `--up` starts what a pod's windows run, from the repository's own Procfile.
    assert.match(
      s,
      /'up:app'\) up_repo '\.\.\/app' '\.env\.local' '[^']+' "\$@" ;;/,
    );
    assert.ok(
      s.indexOf('if [ "$MODE" = run ]; then\n') < s.indexOf("to_install=()"),
    );
    // The HQ's own command, the siblings' skills and the pointer files of the folder above, before any Feature.
    const hq = s.indexOf("setup_hq\n");
    assert.ok(hq > s.indexOf("clone_repo 'lib'"));
    assert.ok(hq < s.indexOf("install_feature 'python'"));
    assert.ok(s.includes("hq_cmd hq skills sync ||"), s);
    assert.ok(
      s.includes('hq_cmd hq sandbox pointers --dir "$(dirname "$HQ_ROOT")" ||'),
      s,
    );
    // What was left is said last, and only a failed setup is an error.
    const tail = s.slice(s.lastIndexOf("ready 'lib'"));
    assert.match(tail, /log "left for later: \$\{LATER\[\*\]\}/);
    assert.match(tail, /die "not set up: \$\{FAILED\[\*\]\}/);
    assert.equal(tail.trim().endsWith("log 'done'"), true);
  });

  it("runs `env.computed` as a pod's runner does, only where the fleet grants it", () => {
    const app = JSON.parse(JSON.stringify(APP));
    app.customizations.orchestrator.env.computed = [
      { script: "make.sh", exports: ["TEMPLATE"] },
    ];
    setup({ app });
    assert.deepEqual(model().repos[0]!.computed, []);
    assert.match(model().limits.join("\n"), /TEMPLATE .*does not grant/);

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
    assert.ok(
      s.includes(
        `computed_env "$DIR_0" 'make.sh' 'TEMPLATE' 'CHANNEL' || return 1`,
      ),
      s,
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
    assert.equal(
      run('echo "TEMPLATE=t-$CHANNEL-${OTHER_TOKEN:-unseen}"'),
      "TEMPLATE='t-staging-unseen'",
    );
    assert.ok(run("echo TEMPLATE=a; echo EXTRA=b").includes("EXTRA"));
    assert.equal(run("true"), "make.sh did not print TEMPLATE");
  });

  it("holds the pinned pnpm of the base image and activates it through corepack, never by running npm", () => {
    setup();
    const m = model();
    const s = renderSetupScript(m);
    const dockerfile = fs.readFileSync(
      path.join(replicaRoot(), "images/base/Dockerfile"),
      "utf8",
    );
    assert.ok(dockerfile.includes(`ARG PNPM_VERSION=${m.pnpm}`), dockerfile);
    assert.ok(s.includes(`PNPM_VERSION='${m.pnpm}'`), s);
    assert.ok(
      s.includes('corepack prepare "pnpm@$PNPM_VERSION" --activate'),
      s,
    );
    // A pnpm of another version is not used: the Features' flags are the pinned one's.
    assert.ok(s.includes('[ "$have_pnpm" != "$PNPM_VERSION" ]'), s);
    // npm runs once, for a repository whose own lockfile is npm's; it never installs a tool.
    const got = s.match(/^.*\bnpm\b.*$/gm);
    assert.equal(got!.length, 1);
    assert.ok(got![0]!.includes("package-lock.json) cmd=(npm ci "), got![0]!);
    assert.doesNotMatch(s, /\bnpx\b/);
  });

  it("leaves out Node, Postgres and the Features' folders when the fleet asks for none", () => {
    setup({ lib: { ...LIB, features: {} } });
    const s = renderSetupScript(model());
    assert.ok(!s.includes("PNPM_VERSION"), s);
    assert.ok(!s.includes("setup_postgres"), s);
    assert.ok(!s.includes("unpack_features"), s);
    assert.ok(s.includes("clone_repo 'lib'"), s);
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
    assert.ok(called.length > 8);
    // The PostgreSQL package's own commands are programs, not functions of the script.
    const programs = [
      "pg_conftool",
      "pg_ctlcluster",
      "pg_isready",
      "pg_lsclusters",
    ];
    assert.deepEqual(
      called.filter((n) => !defined.has(n) && !programs.includes(n)),
      [],
    );
  });

  it("says to shellcheck that the single-quoted hook runner is meant (older shellchecks flag it as SC2016)", () => {
    setup();
    const lines = renderSetupScript(model()).split("\n");
    const at = lines.findIndex((l) => l.includes("as_dev bash -c '"));
    assert.ok(at > 0);
    assert.equal(lines[at - 1]?.trim(), "# shellcheck disable=SC2016");
  });

  it("sets the role's password on every run, so a changed FACTORY_PG_PASSWORD reaches the role it already has", () => {
    setup();
    const s = renderSetupScript(model());
    const create = s.indexOf("CREATE ROLE %s");
    const alter = s.indexOf("ALTER ROLE %s WITH LOGIN PASSWORD");
    assert.ok(create > 0);
    assert.ok(alter > create);
    // Outside the existence test, and by stdin: the password is never an argument.
    const between = s.slice(create, alter);
    assert.match(between, /\n {2}fi\n/);
    assert.match(
      s.slice(alter, s.indexOf("\n", alter)),
      /\| pg_sql >\/dev\/null/,
    );
  });

  it("names no private folder in what the engine carries: its own source, the part of the script it writes", () => {
    setup();
    const dir = path.join(
      import.meta.dirname,
      "..",
      "src",
      "runtime",
      "in-place",
    );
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
      assert.ok(!own.includes(leak), own);
      assert.ok(!written.includes(leak), written);
    }
  });

  it("is a script bash parses", () => {
    setup();
    const file = path.join(tmp, "setup.sh");
    fs.writeFileSync(file, renderSetupScript(model()));
    const r = spawnSync("bash", ["-n", file], { encoding: "utf8" });
    assert.deepEqual(
      { status: r.status, err: r.stderr },
      { status: 0, err: "" },
    );
  });

  const shellcheck = spawnSync("shellcheck", ["--version"]).status === 0;
  (shellcheck ? it : it.skip)("passes shellcheck", () => {
    setup();
    const file = path.join(tmp, "setup.sh");
    fs.writeFileSync(file, renderSetupScript(model()));
    const r = spawnSync("shellcheck", ["--shell=bash", file], {
      encoding: "utf8",
    });
    assert.deepEqual(
      { status: r.status, out: r.stdout },
      { status: 0, out: "" },
    );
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
    assert.notEqual(r.status, 0);
    assert.ok(r.stderr.includes("run this as root"), r.stderr);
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
    assert.deepEqual(svc.secrets, ["SHARED_LICENCE"]);
    assert.deepEqual(svc.optionalSecrets, []);
    assert.deepEqual(svc.minted, ["HMAC_KEY"]);
    assert.deepEqual(svc.swapped, [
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
    assert.ok(script.includes(`ready 'svc' "$DIR_0" 'SHARED_LICENCE'`), script);
    assert.ok(!script.includes("${HOST_API_KEY"), script);
    assert.ok(!script.includes("${MAYBE_HOST_KEY"), script);
    assert.ok(
      script.includes(
        `printf '%s=%s\\n' 'HOST_API_KEY' "$(sq '${egressToken("sandbox-svc", "HOST_API_KEY")}')"`,
      ),
      script,
    );
    assert.ok(
      script.includes(
        `printf '%s=%s\\n' 'HMAC_KEY' "$(sq "$(minted_value 'svc' 'HMAC_KEY')")"`,
      ),
      script,
    );
  });

  it("says what a sandbox does not do about the proxy: the allow list is not enforced and the values are the platform's", () => {
    setup({ svc: CREDS });
    const limits = model().limits.join("\n");
    assert.match(
      limits,
      /svc: the allow list of its `egress` block is not enforced/,
    );
    assert.match(
      limits,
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
    assert.deepEqual(svc.swapped, []);
    assert.deepEqual(svc.secrets, ["HOST_API_KEY", "SHARED_LICENCE"]);
  });

  it("makes a minted value once and keeps it: a second run writes the same one, 0600 in a 0700 folder", () => {
    setup({ svc: CREDS });
    const script = renderSetupScript(model());
    const fn = /^minted_value\(\) \{.*?^\}$/ms.exec(script)?.[0];
    assert.notEqual(fn, undefined);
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
    assert.equal(first.status, 0);
    assert.match(first.stdout, /^[A-Za-z0-9_-]{32}$/);
    assert.equal(call().stdout, first.stdout);
    const file = path.join(state, "minted", "svc", "HMAC_KEY");
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.equal(fs.statSync(path.dirname(file)).mode & 0o777, 0o700);
    // Another name, or another repository, is another value.
    const other = spawnSync(
      "bash",
      [
        "-c",
        `set -euo pipefail\nSTATE_DIR=${state}\n${fn}\nminted_value svc OTHER`,
      ],
      { encoding: "utf8" },
    );
    assert.notEqual(other.stdout, first.stdout);
  });

  it("deepens the HQ's checkout (the HQ's own checks read its history and tags) and installs ssh-keygen", () => {
    setup();
    const script = renderSetupScript(model());
    assert.ok(script.includes("need ssh-keygen openssh-client"), script);
    assert.ok(script.includes("rev-parse --is-shallow-repository"), script);
    assert.ok(script.includes("fetch --unshallow --tags"), script);
    // Before the HQ's dependencies are installed and its command run.
    assert.ok(script.indexOf("deepen_hq\n") < script.indexOf("hq_cmd install"));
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
      assert.match(
        p.up("--but", "web").out,
        /web: not started[^]*worker: started/,
      );
      assert.match(p.up().out, /web: started[^]*worker: already running/);
      const [web, worker] = [p.pid("web"), p.pid("worker")];
      assert.equal(alive(web) && alive(worker), true);
      assert.ok(p.up("nothing").err.includes("has no process nothing"));
      assert.ok(p.up("--but").err.includes("--but names a process"));
      assert.ok(p.down("web").out.includes("web: stopped"));
      assert.equal(alive(web), false);
      assert.equal(p.down().out, "==> worker: stopped\n");
      assert.equal(alive(worker), false);
      assert.ok(p.down().out.includes("nothing that --up started is running"));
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
      assert.match(
        p.call(`PATH=${slow}:$PATH; ${up}; ${up}`).out,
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
      assert.ok(p.down("web").out.includes("web: not running"));
      assert.equal(alive(process.pid), true);
      try {
        assert.ok(p.up("web").out.includes("web: started"));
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
      assert.equal(say("pnpm run test:e2e").err, "");
      try {
        p.up("web");
        assert.match(
          say("pnpm run test:e2e").err,
          /^warning: app: --up has these running: web\. .*--down app$/m,
        );
        assert.equal(say("psql").err, "");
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
      assert.equal(
        t.command,
        `bash .hq/sandbox-setup.sh --up ${t.name}${server ? ` --but ${server}` : ""}`,
      );
    }
    assert.equal(
      terminals.some((t) => t.command.includes("--but")),
      true,
    );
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
    assert.equal(r.stderr, "");
    const record = JSON.parse(
      fs.readFileSync(path.join(state, "last.json"), "utf8"),
    ) as Record<string, unknown>;
    assertParts(record, {
      version: 1,
      status: "running",
      pid: r.pid,
      script: createHash("sha256").update(fs.readFileSync(file)).digest("hex"),
    });
    assert.deepEqual(Object.keys(record.steps as object), ["one", "two"]);
  });
});

describe("where the script goes on each platform", () => {
  it("is told for Claude Code, Codex and GitHub Actions, in words", () => {
    assert.deepEqual(
      [...SANDBOX_PLATFORMS],
      ["claude-code", "codex", "antigravity", "github-actions"],
    );
    const text = SANDBOX_PLATFORMS.map((p) => platformGuidance(p).join("\n"));
    assert.match(text[0]!, /Claude Code[^]*setup script/);
    assert.match(text[1]!, /Codex[^]*Install script[^]*Start skill[^]*--start/);
    assert.match(text[2]!, /Antigravity[^]*\.agents\/environment\.json/);
    assert.match(text[3]!, /GitHub Actions[^]*run:/);
    for (const t of text) assert.ok(t.includes(".hq/sandbox-setup.sh"), t);
  });

  it("keeps the script itself agent-agnostic: no platform's variable decides what it does", () => {
    // Platforms get helpers around the script (guidance, a hook, a file of theirs); the script is one.
    for (const file of ["render.ts", "parts.ts", "model.ts"]) {
      const source = fs.readFileSync(
        path.join(
          import.meta.dirname,
          "..",
          "src",
          "runtime",
          "in-place",
          file,
        ),
        "utf8",
      );
      assert.doesNotMatch(source, /\b(CLAUDE_CODE_\w+|CLAUDECODE|CODEX_\w+)/);
    }
  });

  it("names the file it was given, not a default, when there is one", () => {
    assert.ok(
      platformGuidance("codex", "tools/box.sh")
        .join("\n")
        .includes("tools/box.sh"),
    );
  });
});

maybe("`sandbox setup`", () => {
  it("prints the script alone on stdout and the limits and the platforms on stderr", async () => {
    setup();
    const r = await runCli(
      env,
      "sandbox",
      "setup",
      "--fleet",
      path.join(hqDir, "factory.yml"),
    );
    assert.equal(r.code, 0);
    assert.equal(r.out.startsWith("#!/usr/bin/env bash\n"), true);
    assert.ok(r.out.includes("clone_repo 'app'"), r.out);
    assert.match(r.err, /This sandbox is set up in place/);
    assert.match(r.err, /no isolation between the repositories/);
    for (const p of ["Claude Code", "Codex", "GitHub Actions"])
      assert.ok(r.err.includes(p), r.err);
    assert.ok(!r.err.includes("#!/usr/bin/env bash"), r.err);
  });

  it("writes --out as an executable file and says where, and writes nothing else", async () => {
    setup();
    const out = path.join(tmp, "out", "sandbox-setup.sh");
    const before = fs.readdirSync(tmp).sort();
    const r = await runCli(
      env,
      "sandbox",
      "setup",
      "--fleet",
      path.join(hqDir, "factory.yml"),
      "--out",
      out,
    );
    assert.equal(r.code, 0);
    assert.ok(r.out.includes(`wrote ${out}`), r.out);
    assert.ok(r.out.includes("no isolation between the repositories"), r.out);
    assert.ok(r.out.includes(out), r.out);
    assert.notEqual(fs.statSync(out).mode & 0o111, 0);
    assert.match(fs.readFileSync(out, "utf8"), /^#!\/usr\/bin\/env bash\n/);
    assert.deepEqual(fs.readdirSync(tmp).sort(), [...before, "out"].sort());
  });

  it("answers one platform with --platform, and refuses another name", async () => {
    setup();
    const fleet = path.join(hqDir, "factory.yml");
    const one = await runCli(
      env,
      "sandbox",
      "setup",
      "--fleet",
      fleet,
      "--platform",
      "codex",
    );
    assert.ok(one.err.includes("Codex cloud"), one.err);
    assert.ok(!one.err.includes("GitHub Actions:"), one.err);
    const bad = await runCli(
      env,
      "sandbox",
      "setup",
      "--fleet",
      fleet,
      "--platform",
      "vim",
    );
    assert.equal(bad.code, 2);
    assert.match(
      bad.err,
      /--platform is one of claude-code, codex, antigravity, github-actions/,
    );
  });

  it("lists the hosts to allow and the secrets the platform holds, and writes Antigravity's own file", async () => {
    setup();
    const fleet = path.join(hqDir, "factory.yml");
    const adapter = path.join(tmp, "environment.json");
    const r = await runCli(
      env,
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
    assert.equal(r.code, 0);
    const j = JSON.parse(r.out);
    const hosts = (j.hosts as { host: string; why: string[] }[]).map(
      (h) => h.host,
    );
    // The package archive and npm, always; the list is sorted and each name is said once.
    assert.deepEqual(
      ["archive.ubuntu.com", "registry.npmjs.org"].filter(
        (x) => !hosts.includes(x),
      ),
      [],
    );
    assert.deepEqual(hosts, [...new Set(hosts)].sort());
    // The file Antigravity reads, not the script.
    const file = JSON.parse(fs.readFileSync(adapter, "utf8")) as {
      install: string;
      terminals: unknown[];
    };
    assert.equal(file.install, "bash .hq/sandbox-setup.sh");
    assert.ok(
      file.terminals.some((x) =>
        isDeepStrictEqual(x, {
          name: "app",
          command: "bash .hq/sandbox-setup.sh --up app --but web",
        }),
      ),
    );
    assert.equal(
      j.adapters[".agents/environment.json"],
      fs.readFileSync(adapter, "utf8"),
    );
  });

  it("answers --json with the script, the limits and the guidance", async () => {
    setup();
    const r = await runCli(
      env,
      "sandbox",
      "setup",
      "--fleet",
      path.join(hqDir, "factory.yml"),
      "--json",
    );
    assert.equal(r.code, 0);
    const j = JSON.parse(r.out) as {
      script: string;
      repositories: string[];
      features: { name: string }[];
      limits: string[];
      platforms: Record<string, string[]>;
    };
    assert.deepEqual(j.repositories, ["app", "lib"]);
    assert.deepEqual(
      j.features.map((f) => f.name),
      ["python", "tsx"],
    );
    assert.deepEqual(Object.keys(j.platforms), [...SANDBOX_PLATFORMS]);
    assert.match(j.script, /^#!\/usr\/bin\/env bash/);
    assert.ok(j.limits.length > 3);
  });

  it("is exit 1 with the reason when a repository is not checked out", async () => {
    setup();
    fs.rmSync(path.join(tmp, "lib"), { recursive: true });
    const r = await runCli(
      env,
      "sandbox",
      "setup",
      "--fleet",
      path.join(hqDir, "factory.yml"),
    );
    assert.equal(r.code, 1);
    assert.match(r.err, /lib is not checked out next to the HQ/);
    assert.equal(r.out, "");
  });

  it("is exit 2 with one line when there is no fleet file", async () => {
    const r = await runCli(
      env,
      "sandbox",
      "setup",
      "--fleet",
      path.join(tmp, "nope", "factory.yml"),
    );
    assert.equal(r.code, 2);
    assert.equal(r.out, "");
  });

  it("takes the group alone as a usage error that names the verb", async () => {
    const r = await runCli(env, "sandbox");
    assert.equal(r.code, 2);
    assert.match(r.err, /sandbox takes one of/);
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
    const r = await runCli(
      env,
      "sandbox",
      "pointers",
      "--fleet",
      fleet(),
      "--dir",
      tmp,
    );
    assert.equal(r.code, 0);
    assert.ok(
      r.out.includes(
        `pointers in ${tmp}: the HQ is ./hq (5 written, 0 kept, 0 skipped)`,
      ),
      r.out,
    );
    assert.ok(read("AGENTS.md").includes("The HQ is `./hq`"));
    assert.ok(
      read("AGENTS.md").includes("node hq/packages/hq/bin/hq.mjs ready"),
    );
    assert.equal(
      read("CLAUDE.md"),
      "@AGENTS.md\n@hq/AGENTS.md\n\n<!-- written by `hq sandbox pointers`; the HQ is ./hq -->\n",
    );
    assert.deepEqual(JSON.parse(read(".gemini/settings.json")), {
      context: { fileName: ["AGENTS.md"] },
    });
    assert.deepEqual(JSON.parse(read(".claude/settings.json")), {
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
    assert.equal(
      fs.readlinkSync(path.join(tmp, ".claude", "skills")),
      path.join("..", "hq", ".claude", "skills"),
    );
    assert.equal(
      fs.realpathSync(path.join(tmp, ".claude", "skills")),
      path.join(hq, ".agents", "skills"),
    );
    const marker = JSON.parse(read(".hq-pointers.json"));
    assert.equal(marker.hq, "hq");
    assert.deepEqual(
      Object.keys(marker.files).sort(),
      [
        ".claude/settings.json",
        ".claude/skills",
        ".gemini/settings.json",
        "AGENTS.md",
        "CLAUDE.md",
      ].sort(),
    );
    // A second run keeps every file.
    const again = await runCli(
      env,
      "sandbox",
      "pointers",
      "--fleet",
      fleet(),
      "--dir",
      tmp,
    );
    assert.ok(again.out.includes("(0 written, 5 kept, 0 skipped)"), again.out);
    // The HQ's hooks change: the file this verb wrote is rewritten.
    fs.writeFileSync(
      path.join(hq, ".claude", "settings.json"),
      JSON.stringify({ hooks: {} }),
    );
    const changed = await runCli(
      env,
      "sandbox",
      "pointers",
      "--fleet",
      fleet(),
      "--dir",
      tmp,
    );
    assert.ok(
      changed.out.includes("(1 written, 4 kept, 0 skipped)"),
      changed.out,
    );
    assert.deepEqual(JSON.parse(read(".claude/settings.json")), { hooks: {} });
  });

  it("never writes over a person's own file, and --dry-run writes nothing", async () => {
    setup();
    fs.writeFileSync(path.join(tmp, "AGENTS.md"), "# Mine\n");
    const dry = await runCli(
      env,
      "sandbox",
      "pointers",
      "--fleet",
      fleet(),
      "--dir",
      tmp,
      "--dry-run",
    );
    assert.equal(dry.code, 0);
    assert.match(dry.out, /would write .*CLAUDE\.md/);
    assert.match(
      dry.out,
      /skipped: AGENTS\.md is there and is not what this verb wrote/,
    );
    assert.equal(fs.existsSync(path.join(tmp, "CLAUDE.md")), false);
    const r = await runCli(
      env,
      "sandbox",
      "pointers",
      "--fleet",
      fleet(),
      "--dir",
      tmp,
    );
    assert.equal(r.code, 0);
    assert.equal(read("AGENTS.md"), "# Mine\n");
    assert.equal(fs.existsSync(path.join(tmp, "CLAUDE.md")), true);
    assert.equal(
      JSON.parse(read(".hq-pointers.json")).files["AGENTS.md"],
      undefined,
    );
    // A person then edits a file this verb wrote: it becomes theirs.
    fs.appendFileSync(path.join(tmp, "CLAUDE.md"), "my line\n");
    const after = await runCli(
      env,
      "sandbox",
      "pointers",
      "--fleet",
      fleet(),
      "--dir",
      tmp,
    );
    assert.match(
      after.out,
      /skipped: CLAUDE\.md is there and is not what this verb wrote/,
    );
    assert.ok(read("CLAUDE.md").includes("my line"));
  });

  it("writes nothing in the HQ's own folder, and refuses a folder that does not hold the HQ", async () => {
    setup();
    const own = await runCli(
      env,
      "sandbox",
      "pointers",
      "--fleet",
      fleet(),
      "--dir",
      hq,
    );
    assert.equal(own.code, 0);
    assert.match(own.err, /nothing to write: .* is the HQ's own folder/);
    assert.equal(fs.existsSync(path.join(hq, ".hq-pointers.json")), false);
    const other = path.join(tmp, "elsewhere");
    fs.mkdirSync(other);
    const bad = await runCli(
      env,
      "sandbox",
      "pointers",
      "--fleet",
      fleet(),
      "--dir",
      other,
    );
    assert.equal(bad.code, 2);
    assert.match(bad.err, /does not hold the HQ's checkout/);
    const none = await runCli(env, "sandbox", "pointers", "--fleet", fleet());
    assert.equal(none.code, 2);
    assert.match(none.err, /needs --dir/);
  });
});

describe("the runtime seam", () => {
  it("says what `in-place` is, and how the verb makes it", () => {
    assert.match(
      runtimeOf({ runtime: "in-place" }).notBuilt!,
      /hq sandbox setup/,
    );
  });
});
