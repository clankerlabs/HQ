import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as fs from "node:fs";
import * as path from "node:path";
import * as yaml from "yaml";
import {
  provision,
  purge,
  teardown,
} from "../../src/container/single-container.ts";
import { provisionPod } from "../../src/container/pod-provision.ts";
import { podGitToken } from "../../src/container/git-token.ts";
import { GIT_TOKEN_PATH } from "../../src/container/env.ts";
import { sharedMasker } from "../../src/providers/secrets/mask.ts";
import { HostSpecSchema, type HostSpec } from "../../src/schema/host.ts";
import {
  FIXTURES,
  containerFake,
  findScript,
  heredocFile,
  podInputFor,
  type Fake,
} from "./helpers.ts";

/**
 * A host with no gateway (an agent's sandbox, a CI runner) gives its pods a git token through the
 * platform's own secret mechanism: the host spec NAMES the environment variable (`git.tokenEnv`), the
 * engine reads it at each provision and writes it into one 0600 file per dev container on the host,
 * mounted read-only at GIT_TOKEN_PATH. The token is never in the compose file, an env file, the
 * container's environment, the record, a log line or the state store.
 */
// Built at run time, so this file holds no token-shaped literal.
const TOKEN = ["ghp", "LEAKCANARY0123456789abcdefABCDEF"].join("_");
const VAR = "HQ_GIT_TOKEN";

function rawHost(): Record<string, unknown> {
  return yaml.parse(
    fs.readFileSync(path.join(FIXTURES, "hosts", "acme-hel1.yml"), "utf8"),
  ) as Record<string, unknown>;
}

/** One person's own machine: the only host `git.tokenEnv` is for (the example, with its gateway dropped). */
function thisMachine(): Record<string, unknown> {
  const raw = yaml.parse(
    fs.readFileSync(
      path.join(
        import.meta.dirname,
        "..",
        "..",
        "..",
        "..",
        "examples",
        ".hq",
        "hosts",
        "docker.yml",
      ),
      "utf8",
    ),
  ) as Record<string, unknown>;
  delete raw.gateway;
  return raw;
}

async function tokenFake(
  env: Record<string, string> = { [VAR]: TOKEN },
): Promise<Fake> {
  const f = await containerFake({ env });
  f.input = {
    ...f.input,
    spec: { ...f.input.spec, git: { tokenEnv: VAR } } as HostSpec,
  };
  return f;
}

/** Everything the engine wrote or said, except the one file that is the token. */
function everythingBut(f: Fake, tokenFile: string): string {
  const scripts = f.sshScripts
    .map((s) => s.script)
    .map((s) =>
      s.includes(tokenFile) ? s.replace(heredocFile(s, tokenFile), "") : s,
    );
  return [...scripts, ...f.logs, JSON.stringify(f.calls)].join("\n");
}

describe("the host spec: git.tokenEnv", () => {
  it("names a variable on a host with no gateway, and nothing else", () => {
    const ok = HostSpecSchema.safeParse({
      ...thisMachine(),
      git: { tokenEnv: VAR },
    });
    assert.equal(ok.success, true);
    for (const bad of [
      { tokenEnv: "ghp_0123" },
      { tokenEnv: "lower_case" },
      { tokenEnv: VAR, value: TOKEN },
      {},
    ])
      assert.equal(
        HostSpecSchema.safeParse({ ...thisMachine(), git: bad }).success,
        false,
      );
  });

  it("is refused on a server: one shared write credential would replace each person's grant", () => {
    const server = HostSpecSchema.safeParse({
      ...rawHost(),
      git: { tokenEnv: VAR },
    });
    assert.equal(server.success, false);
    const issues = server.error!.issues.filter(
      (i) => i.path.join(".") === "git.tokenEnv",
    );
    assert.match(
      issues.map((i) => i.message).join("\n"),
      /only for a host that is one person's own machine \(`transport.provider: local`\): a host reached over `ssh` can admit many people/,
    );
  });

  it("is refused beside a gateway: a pod's git credential has one source", () => {
    const withGateway = HostSpecSchema.safeParse({
      ...thisMachine(),
      git: { tokenEnv: VAR },
      gateway: { host: "gateway.acme.example", imageTag: "v2.0.0" },
    });
    assert.equal(withGateway.success, false);
    const messages = withGateway.error!.issues.map((i) => i.message);
    assert.ok(
      messages
        .join("\n")
        .includes("`git.tokenEnv` is for a host with no gateway"),
    );
  });
});

describe("podGitToken", () => {
  const spec = { id: "local", git: { tokenEnv: VAR } } as Pick<
    HostSpec,
    "id" | "git" | "gateway"
  >;

  it("reads the named variable, and masks it from then on", () => {
    assert.equal(podGitToken(spec, { [VAR]: TOKEN }), TOKEN);
    assert.ok(!sharedMasker.mask(`a line with ${TOKEN}`).includes(TOKEN));
  });

  it("is absent on a host that names none", () => {
    assert.equal(podGitToken({ id: "h" }, { [VAR]: TOKEN }), undefined);
  });

  it("refuses an unset variable and a value that is not one token, naming only the variable", () => {
    assert.throws(() => podGitToken(spec, {}), {
      message:
        /`HQ_GIT_TOKEN` is not set where the engine runs.*secret mechanism/,
    });
    for (const bad of ["short", `${TOKEN} extra`, `${TOKEN}\n`]) {
      let message = "";
      try {
        podGitToken(spec, { [VAR]: bad });
      } catch (e) {
        message = (e as Error).message;
      }
      assert.ok(message.includes("does not hold one git token"), message);
      assert.ok(!message.includes(bad.trim()), message);
    }
  });

  it("refuses a spec that has a gateway too", () => {
    assert.throws(
      () =>
        podGitToken(
          { ...spec, gateway: {} as HostSpec["gateway"] },
          { [VAR]: TOKEN },
        ),
      { message: /for a host with no gateway/ },
    );
  });
});

describe("a single container on a host with no gateway", () => {
  const dir = "/opt/factory/containers/dev-alice";
  const tokenFile = `${dir}/git-token`;

  it("writes the token into one 0600 file, mounts it read-only as a secret, and puts it nowhere else", async () => {
    const f = await tokenFake();
    await provision(f.input, f.deps);
    const script = findScript(f, "docker-compose.dev-alice.yml");
    assert.equal(heredocFile(script, tokenFile), `${TOKEN}\n`);
    // Written under umask 077 and given 0600, before the compose is.
    const write = script.indexOf(`cat > '${tokenFile}'`);
    assert.ok(
      script.lastIndexOf("umask 077", write) >
        script.lastIndexOf("umask 022", write),
    );
    assert.ok(script.includes(`chmod 0600 '${tokenFile}'`), script);
    const compose = heredocFile(script, `${dir}/docker-compose.dev-alice.yml`);
    assert.ok(compose.includes(`${tokenFile}:${GIT_TOKEN_PATH}:ro`), compose);
    assert.ok(!compose.includes(TOKEN), compose);
    for (const other of ["env", "compose.env", "container.json"])
      assert.ok(!heredocFile(script, `${dir}/${other}`).includes(TOKEN));
    // Not a log line, not a call to any API (the state store included), not another script.
    assert.ok(!everythingBut(f, tokenFile).includes(TOKEN));
  });

  it("an unset variable stops the provision before anything is written or minted", async () => {
    const f = await tokenFake({});
    await assert.rejects(provision(f.input, f.deps), {
      message: /`HQ_GIT_TOKEN` is not set/,
    });
    assert.deepEqual(f.sshScripts, []);
  });

  it("teardown and purge remove the token file with the container", async () => {
    for (const down of [teardown, purge]) {
      const f = await tokenFake();
      await down(f.input, f.deps);
      const script = findScript(f, "down --remove-orphans");
      const rm = script.split("\n").find((l) => l.startsWith("rm -f "));
      assert.ok(rm?.includes(`'${tokenFile}'`), rm);
      // Removed before the folder, so the `rmdir` that follows finds it empty.
      assert.ok(script.indexOf(rm!) < script.indexOf(`rmdir '${dir}'`));
      assert.ok(
        ![...f.sshScripts.map((s) => s.script), ...f.logs]
          .join("\n")
          .includes(TOKEN),
      );
    }
  });

  it("a host that names no token writes none and removes one a previous spec left", async () => {
    const f = await containerFake();
    await provision(f.input, f.deps);
    const script = findScript(f, "docker-compose.dev-alice.yml");
    assert.ok(!script.includes(`cat > '${tokenFile}'`), script);
    assert.ok(script.includes(`rm -f '${tokenFile}'`), script);
    assert.ok(
      !heredocFile(script, `${dir}/docker-compose.dev-alice.yml`).includes(
        GIT_TOKEN_PATH,
      ),
    );
  });
});

describe("a pod on a host with no gateway", () => {
  const dir = "/opt/factory/containers/dev-alice";

  it("stages the token 0600 per member, recreates a member whose token changed, and mounts it read-only into members only", async () => {
    const f = await tokenFake();
    await provisionPod(podInputFor(f), f.deps);
    const script = findScript(f, "pod-selected=");
    for (const svc of ["hello", "other"]) {
      const file = `${dir}/${svc}/git-token`;
      assert.equal(heredocFile(script, `${file}.tmp`), `${TOKEN}\n`);
      assert.ok(script.includes(`chmod 0600 '${file}.tmp'`), script);
      assert.ok(script.includes(`install_mv '${file}' && M=1`), script);
    }
    const compose = heredocFile(
      script,
      `${dir}/docker-compose.dev-alice.yml.tmp`,
    );
    assert.ok(!compose.includes(TOKEN), compose);
    const doc = yaml.parse(compose.replace(/^#.*\n/gm, "")) as {
      services: Record<string, { volumes?: string[] }>;
    };
    for (const [name, svc] of Object.entries(doc.services)) {
      const mounts = (svc.volumes ?? []).filter((v) =>
        v.endsWith(`:${GIT_TOKEN_PATH}:ro`),
      );
      assert.deepEqual(
        mounts,
        ["hello", "other"].includes(name)
          ? [`${dir}/${name}/git-token:${GIT_TOKEN_PATH}:ro`]
          : [],
      );
    }
    let rest = script;
    for (const svc of ["hello", "other"])
      rest = rest.replace(heredocFile(rest, `${dir}/${svc}/git-token.tmp`), "");
    assert.ok(
      ![
        rest,
        ...f.sshScripts.map((s) => s.script).filter((s) => s !== script),
        ...f.logs,
        JSON.stringify(f.calls),
      ]
        .join("\n")
        .includes(TOKEN),
    );
  });

  it("a host that names no token removes a member's token file and recreates that member", async () => {
    const f = await containerFake();
    await provisionPod(podInputFor(f), f.deps);
    const script = findScript(f, "pod-selected=");
    assert.ok(!script.includes("git-token.tmp"), script);
    assert.ok(
      script.includes(
        `if [ -f '${dir}/hello/git-token' ]; then rm -f '${dir}/hello/git-token'; M=1; fi`,
      ),
      script,
    );
  });
});
