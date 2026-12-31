import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { tempDir, assertParts } from "@clankerlabs/common/testing";
import { run, type Io } from "../src/cli.ts";

/**
 * The in-place script RUNNING: `hq sandbox setup` renders the setup script of a small fleet, and the
 * script runs TWICE in a fresh `ubuntu:24.04` container that has no Docker (so no container runtime to
 * lean on: the sandbox of a platform). The second run must leave the same tree as the first, and the
 * repository's own tests (which read the env file, Postgres and the Features' tools) pass in it, both
 * as the repository's `provision` hook while the script runs and on their own afterwards.
 *
 * What the "platform" supplies, as a real one does: the system image, a Node with pnpm (`/opt/node22`
 * of this machine, mounted read-only: the Features that install with pnpm need it), and the network
 * through a proxy of its own (apt over https, the proxy's CA for the tools). The fleet's clone URLs
 * are served from a folder of this test.
 *
 * Network lane (`*.net.test.ts`, `pnpm run test:net`): it needs Docker, a proxy in the environment and
 * the Ubuntu image from a mirror, and says so and checks nothing without them.
 */
const docker = (args: string[], opts: { timeout?: number } = {}) =>
  spawnSync("docker", args, {
    encoding: "utf8",
    timeout: opts.timeout ?? 120_000,
    maxBuffer: 64 * 1024 * 1024,
  });

const IMAGES = [
  "mirror.gcr.io/library/ubuntu:24.04",
  "public.ecr.aws/docker/library/ubuntu:24.04",
  "ubuntu:24.04",
];
const haveDocker =
  docker(["version", "--format", "{{.Server.Version}}"]).status === 0;
const image = haveDocker
  ? IMAGES.find((i) => docker(["image", "inspect", i]).status === 0)
  : undefined;
const proxy = process.env.HTTPS_PROXY ?? process.env.https_proxy;
const ca = process.env.SSL_CERT_FILE ?? "/root/.ccr/ca-bundle.crt";
const node = "/opt/node22";
const ready = !!image && !!proxy && fs.existsSync(ca) && fs.existsSync(node);
const maybe = ready ? describe : describe.skip;

const NAME = (user: string) => `hq-in-place-test-${user}`;

const REPO_TESTS = `#!/usr/bin/env bash
# The repository's own tests: what the env file, Postgres and the Features gave it.
set -euo pipefail
cd "$(dirname "$0")/.."
set -a; . ./.env.local; set +a
[ "$API_TOKEN" = "token-from-the-sandbox" ] || { echo "API_TOKEN not carried"; exit 1; }
[ "$GREETING" = "hello from the file" ] || { echo "GREETING not carried"; exit 1; }
[ -z "\${MAYBE_TOKEN:-}" ] || { echo "an optional secret appeared"; exit 1; }
psql "$DATABASE_URL" -tAc 'select 1' | grep -qx 1
psql "$TEST_DATABASE_URL" -tAc 'select current_database()' | grep -qx app_test
python3 -c 'import sys; assert sys.version_info >= (3, 10)'
tsx --version >/dev/null
echo "repository tests passed"
`;

const DEVCONTAINER = {
  name: "app",
  image: "acme/app",
  forwardPorts: [3000],
  portsAttributes: { "3000": { label: "web" } },
  features: {
    "ghcr.io/acme/features/python": {},
    "ghcr.io/acme/features/postgres": {},
    "ghcr.io/acme/features/tsx": {},
    "ghcr.io/acme/features/mosh": {},
  },
  onCreateCommand: "echo post-clone-ran > .post-clone-ran",
  postCreateCommand: { "repository tests": "bash tests/run.sh" },
  containerEnv: { GREETING: "hello from the file" },
  customizations: {
    orchestrator: {
      ports: { web: { auth: "none" } },
      services: {
        postgres: {
          version: "image-provided",
          // The containers share the host's network, and a set-up sandbox runs its own database on 5432.
          port: 15432,
          databases: ["app_dev", "app_test"],
          exports: { DATABASE_URL: "app_dev", TEST_DATABASE_URL: "app_test" },
        },
      },
      env: {
        file: ".env.local",
        secrets: ["API_TOKEN"],
        optionalSecrets: ["MAYBE_TOKEN"],
      },
    },
  },
};

/**
 * Every file of the container by name, type, mode, owner and size, and by content: what a second run
 * must not change. Left out are what is not the script's to hold still: the running programs' own
 * files (\`/proc\`, \`/run\`, the logs, PostgreSQL's data, which changes while it runs), the script's record
 * of each run (\`last.json\` and \`runs/\`, which every run writes) and the mounts of this test.
 */
const TREE = `
set -eu
skip='^/(proc|sys|dev|run|tmp|ca\\.crt|opt/node22|remotes|var/log|var/lib/postgresql|var/lib/hq-sandbox/runs|var/lib/hq-sandbox/last\\.json)(/|[[:space:]]|$)'
find / /work -xdev \\( -type f -o -type d -o -type l \\) -printf '%p\\t%y\\t%m\\t%U:%G\\t%s\\t%l\\n' | grep -Ev "$skip" | sort
echo ----
find / /work -xdev -type f -print0 | grep -zEv "$skip" | sort -z | xargs -0 sha256sum
`;

/** A run that ended with a status other than 0 fails the test with the end of what it printed. */
function succeeded(
  label: string,
  r: { status: number | null; stdout: string; stderr: string },
): void {
  if (r.status !== 0)
    throw new Error(
      `${label} ended with ${r.status}:\n${(r.stdout + r.stderr).split("\n").slice(-40).join("\n")}`,
    );
}

function git(cwd: string, env: NodeJS.ProcessEnv, ...args: string[]): void {
  const r = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8", env });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
}

maybe("the in-place script, run twice in a fresh Ubuntu with no Docker", () => {
  const tmps: string[] = [];
  after(() => {
    for (const user of ["root", "dev"]) docker(["rm", "-f", NAME(user)]);
    for (const tmp of tmps) fs.rmSync(tmp, { recursive: true, force: true });
  });

  /**
   * One run of the whole scenario. As \`root\` the script runs as a platform's own setup does. As \`dev\` it
   * runs as a user with sudo (the sandbox of a platform whose agent is not root): the clones, the env
   * file and the hooks must belong to that user, not to root.
   */
  async function scenario(user: "root" | "dev"): Promise<void> {
    const name = NAME(user);
    // The containers share the host's network: an earlier scenario's database would hold the port.
    docker(["rm", "-f", NAME("root"), NAME("dev")]);
    const tmp = fs.realpathSync(tempDir("in-place-net-"));
    tmps.push(tmp);
    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: tmp,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@example.test",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@example.test",
    };
    // The HQ and the app: checked out on the machine that renders the script, served as remotes to the sandbox.
    const work = path.join(tmp, "work");
    const remotes = path.join(tmp, "remotes", "acme");
    const hq = path.join(work, "hq");
    const app = path.join(work, "app");
    fs.mkdirSync(remotes, { recursive: true });
    const make = (dir: string, files: Record<string, string>) => {
      fs.mkdirSync(dir, { recursive: true });
      git(dir, env, "init", "-q", "-b", "main");
      for (const [f, text] of Object.entries(files)) {
        fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
        fs.writeFileSync(path.join(dir, f), text, { mode: 0o755 });
      }
      git(dir, env, "add", ".");
      git(dir, env, "commit", "-q", "-m", "first");
    };
    make(hq, {
      ".hq/hosts/h.yml": fs.readFileSync(
        path.join(
          import.meta.dirname,
          "fixtures",
          "manifests",
          "hosts",
          "acme-hel1.yml",
        ),
        "utf8",
      ),
      ".hq/factory.yml": `version: 1
host: ./hosts/h.yml
repos:
  - url: https://github.com/acme/hq
    ref: main
    access: { github: { org: acme } }
  - url: https://github.com/acme/app
    ref: main
    access: { github: { org: acme } }
`,
    });
    make(app, {
      ".devcontainer/devcontainer.json": JSON.stringify(DEVCONTAINER, null, 2),
      "tests/run.sh": REPO_TESTS,
    });
    // The sandbox clones `app` from the remotes folder; the checkout here was only to read its file.
    fs.cpSync(path.join(app), path.join(remotes, "app"), { recursive: true });
    fs.rmSync(app, { recursive: true });

    // Render the script from the checkouts (the app comes back for the render, and goes again).
    fs.cpSync(path.join(remotes, "app"), app, { recursive: true });
    const out: string[] = [];
    const err: string[] = [];
    const io: Io = { out: (s) => out.push(s), err: (s) => err.push(s), env };
    const script = path.join(tmp, "sandbox-setup.sh");
    const code = await run(
      [
        "sandbox",
        "setup",
        "--fleet",
        path.join(hq, ".hq", "factory.yml"),
        "--out",
        script,
      ],
      io,
    );
    assert.deepEqual({ code, err }, { code: 0, err: [] });
    fs.rmSync(app, { recursive: true });
    fs.copyFileSync(script, path.join(hq, "sandbox-setup.sh"));

    docker(["rm", "-f", name]);
    const started = docker([
      "run",
      "-d",
      "--name",
      name,
      "--network",
      "host",
      "-v",
      `${work}:/work`,
      "-v",
      `${path.join(tmp, "remotes")}:/remotes:ro`,
      "-v",
      `${node}:/opt/node22:ro`,
      "-v",
      `${ca}:/ca.crt:ro`,
      "-e",
      `HTTPS_PROXY=${proxy}`,
      "-e",
      `https_proxy=${proxy}`,
      "-e",
      `NO_PROXY=${process.env.NO_PROXY ?? process.env.no_proxy ?? ""}`,
      "-e",
      "SSL_CERT_FILE=/ca.crt",
      "-e",
      "CURL_CA_BUNDLE=/ca.crt",
      "-e",
      "NODE_EXTRA_CA_CERTS=/ca.crt",
      "-e",
      "GIT_SSL_CAINFO=/ca.crt",
      "-e",
      "PATH=/opt/node22/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
      "-e",
      "GIT_CONFIG_COUNT=1",
      "-e",
      "GIT_CONFIG_KEY_0=url./remotes/.insteadOf",
      "-e",
      "GIT_CONFIG_VALUE_0=https://github.com/",
      "-e",
      "GIT_CONFIG_GLOBAL=/dev/null",
      "-e",
      "API_TOKEN=token-from-the-sandbox",
      image!,
      "sleep",
      "infinity",
    ]);
    assert.equal(started.stderr, "");
    const sh = (cmd: string, timeout = 900_000) =>
      docker(["exec", name, "bash", "-c", cmd], { timeout });
    // No container runtime in it: that is the point.
    assert.equal(sh("command -v docker || echo none").stdout.trim(), "none");
    // What the platform's own image is: apt over https through the proxy (the sources are http in the image).
    const prelude = sh(
      `set -e
printf 'Acquire::https::Proxy "%s";\\nAcquire::https::CaInfo "/ca.crt";\\n' "$HTTPS_PROXY" > /etc/apt/apt.conf.d/99egress
sed -i 's#http://#https://#' /etc/apt/sources.list.d/ubuntu.sources`,
    );
    assert.equal(prelude.status, 0);

    if (user === "dev") {
      // A platform whose agent is not root: a user with sudo, owning the folders it works in, and the
      // Node the platform supplies on the system path (sudo resets PATH, as it does on the platform).
      const account = sh(
        `set -e
apt-get update -qq >/dev/null
apt-get install -y -qq sudo >/dev/null
useradd -m -s /bin/bash dev
echo 'dev ALL=(ALL) NOPASSWD:ALL' > /etc/sudoers.d/dev
chmod 0440 /etc/sudoers.d/dev
# The remotes are folders of root's here, not a server: git must trust them for another user.
printf '[safe]\\n\\tdirectory = *\\n' > /etc/gitconfig
chown -R dev:dev /work
for f in /opt/node22/bin/*; do ln -s "$f" /usr/local/bin/; done`,
      );
      assertParts(
        { status: account.status, err: account.stderr },
        {
          status: 0,
        },
      );
    }
    // The script is run by `user`; as dev it asks for root itself (sudo -E), which is the path under test.
    const as = (cmd: string, env = "") =>
      user === "root"
        ? sh(`${env} ${cmd}`)
        : sh(`runuser -u dev -- env HOME=/home/dev ${env} bash -c '${cmd}'`);
    const setup = (env = "") =>
      as("bash /work/hq/sandbox-setup.sh /work/hq 2>&1", env);

    const first = setup();
    succeeded("the first run", first);
    const treeOne = sh(TREE).stdout;
    assert.ok(treeOne.length > 1000);
    // Not vacuous: what the script made is in what is compared.
    for (const made of [
      "/usr/local/bin/tsx",
      "/work/app/.env.local",
      "/var/lib/hq-sandbox/feature-python-",
      "/usr/lib/postgresql/16/bin/postgres",
    ])
      assert.ok(treeOne.includes(made), treeOne);
    assert.ok(
      sh("cat /work/app/.env.local").stdout.includes("@localhost:15432/"),
    );

    const second = setup();
    succeeded("the second run", second);
    // Nothing is installed or written the second time.
    assert.match(second.stdout, /feature python: already installed/);
    assert.match(second.stdout, /feature tsx: already installed/);
    assert.doesNotMatch(
      second.stdout,
      /Unpacking|Setting up|Selecting previously/,
    );
    assert.doesNotMatch(second.stdout, /env file \/work\/app/);
    const treeTwo = sh(TREE).stdout;
    assert.equal(treeTwo, treeOne);
    // Each run left its record, and the second one says nothing failed.
    assertParts(JSON.parse(sh("cat /var/lib/hq-sandbox/last.json").stdout), {
      status: "ok",
      repos: [{ name: "app", state: "ok" }],
    });
    assert.equal(sh("ls /var/lib/hq-sandbox/runs | wc -l").stdout.trim(), "2");

    // The secret is in the env file (0600) and in nothing the script printed.
    assert.equal(sh("stat -c '%a' /work/app/.env.local").stdout.trim(), "600");
    assert.ok(
      !(first.stdout + second.stdout).includes("token-from-the-sandbox"),
    );
    // The clone, the env file and what the hook wrote belong to the user who ran the script.
    assert.deepEqual(
      sh(
        "stat -c '%U' /work/app /work/app/.git /work/app/.env.local /work/app/.post-clone-ran",
      )
        .stdout.trim()
        .split("\n"),
      [user, user, user, user],
    );
    // The post-clone hook ran once.
    assert.equal(
      sh("cat /work/app/.post-clone-ran").stdout.trim(),
      "post-clone-ran",
    );

    // The repository's tests, on their own, after both runs, as that user.
    const tests = as("cd /work/app && bash tests/run.sh 2>&1");
    assert.deepEqual(
      { status: tests.status, out: tests.stdout.trim() },
      {
        status: 0,
        out: "repository tests passed",
      },
    );

    // A rotated password reaches the role that already exists: the env file and the role agree again.
    const old =
      "PGPASSWORD=factory psql -h localhost -p 15432 -U factory -d app_dev -tAc 'select 1' 2>&1";
    assert.equal(sh(old).stdout.trim(), "1");
    const third = setup("FACTORY_PG_PASSWORD=rotated");
    succeeded("the third run, with a rotated password", third);
    assert.match(third.stdout, /env file \/work\/app/);
    assert.notEqual(sh(old).status, 0);
    const rotated = as("cd /work/app && bash tests/run.sh 2>&1");
    assert.deepEqual(
      { status: rotated.status, out: rotated.stdout.trim() },
      {
        status: 0,
        out: "repository tests passed",
      },
    );
    docker(["rm", "-f", name]);
  }

  it("leaves the same tree the second time, and the repository's tests pass in it", async () => {
    await scenario("root");
  });

  it("run by a user with sudo, the same, and what it makes belongs to that user", async () => {
    await scenario("dev");
  });
});
