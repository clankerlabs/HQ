import * as fs from "node:fs";
import * as path from "node:path";
import * as yaml from "yaml";
import {
  provision,
  provisionPod,
  purge,
  teardown,
} from "../../src/container/lifecycle.js";
import { podGitToken } from "../../src/container/git-token.js";
import { GIT_TOKEN_PATH } from "../../src/container/env.js";
import { sharedMasker } from "../../src/providers/secrets/mask.js";
import { HostSpecSchema, type HostSpec } from "../../src/schema/host.js";
import {
  FIXTURES,
  containerFake,
  findScript,
  heredocFile,
  podInputFor,
  type Fake,
} from "./helpers.js";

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
        __dirname,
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
    expect(ok.success).toBe(true);
    for (const bad of [
      { tokenEnv: "ghp_0123" },
      { tokenEnv: "lower_case" },
      { tokenEnv: VAR, value: TOKEN },
      {},
    ])
      expect(
        HostSpecSchema.safeParse({ ...thisMachine(), git: bad }).success,
      ).toBe(false);
  });

  it("is refused on a server: one shared write credential would replace each person's grant", () => {
    const server = HostSpecSchema.safeParse({
      ...rawHost(),
      git: { tokenEnv: VAR },
    });
    expect(server.success).toBe(false);
    const issues = server.error!.issues.filter(
      (i) => i.path.join(".") === "git.tokenEnv",
    );
    expect(issues.map((i) => i.message).join("\n")).toMatch(
      /only for a host that is one person's own machine \(`transport.provider: local`\): a host reached over `ssh` can admit many people/,
    );
  });

  it("is refused beside a gateway: a pod's git credential has one source", () => {
    const withGateway = HostSpecSchema.safeParse({
      ...thisMachine(),
      git: { tokenEnv: VAR },
      gateway: { host: "gateway.acme.example", imageTag: "v2.0.0" },
    });
    expect(withGateway.success).toBe(false);
    const messages = withGateway.error!.issues.map((i) => i.message);
    expect(messages.join("\n")).toContain(
      "`git.tokenEnv` is for a host with no gateway",
    );
  });
});

describe("podGitToken", () => {
  const spec = { id: "local", git: { tokenEnv: VAR } } as Pick<
    HostSpec,
    "id" | "git" | "gateway"
  >;

  it("reads the named variable, and masks it from then on", () => {
    expect(podGitToken(spec, { [VAR]: TOKEN })).toBe(TOKEN);
    expect(sharedMasker.mask(`a line with ${TOKEN}`)).not.toContain(TOKEN);
  });

  it("is absent on a host that names none", () => {
    expect(podGitToken({ id: "h" }, { [VAR]: TOKEN })).toBeUndefined();
  });

  it("refuses an unset variable and a value that is not one token, naming only the variable", () => {
    expect(() => podGitToken(spec, {})).toThrow(
      /`HQ_GIT_TOKEN` is not set where the engine runs.*secret mechanism/,
    );
    for (const bad of ["short", `${TOKEN} extra`, `${TOKEN}\n`]) {
      let message = "";
      try {
        podGitToken(spec, { [VAR]: bad });
      } catch (e) {
        message = (e as Error).message;
      }
      expect(message).toContain("does not hold one git token");
      expect(message).not.toContain(bad.trim());
    }
  });

  it("refuses a spec that has a gateway too", () => {
    expect(() =>
      podGitToken(
        { ...spec, gateway: {} as HostSpec["gateway"] },
        { [VAR]: TOKEN },
      ),
    ).toThrow(/for a host with no gateway/);
  });
});

describe("a single container on a host with no gateway", () => {
  const dir = "/opt/factory/containers/dev-alice";
  const tokenFile = `${dir}/git-token`;

  it("writes the token into one 0600 file, mounts it read-only as a secret, and puts it nowhere else", async () => {
    const f = await tokenFake();
    await provision(f.input, f.deps);
    const script = findScript(f, "docker-compose.dev-alice.yml");
    expect(heredocFile(script, tokenFile)).toBe(`${TOKEN}\n`);
    // Written under umask 077 and given 0600, before the compose is.
    const write = script.indexOf(`cat > '${tokenFile}'`);
    expect(script.lastIndexOf("umask 077", write)).toBeGreaterThan(
      script.lastIndexOf("umask 022", write),
    );
    expect(script).toContain(`chmod 0600 '${tokenFile}'`);
    const compose = heredocFile(script, `${dir}/docker-compose.dev-alice.yml`);
    expect(compose).toContain(`${tokenFile}:${GIT_TOKEN_PATH}:ro`);
    expect(compose).not.toContain(TOKEN);
    for (const other of ["env", "compose.env", "container.json"])
      expect(heredocFile(script, `${dir}/${other}`)).not.toContain(TOKEN);
    // Not a log line, not a call to any API (the state store included), not another script.
    expect(everythingBut(f, tokenFile)).not.toContain(TOKEN);
  });

  it("an unset variable stops the provision before anything is written or minted", async () => {
    const f = await tokenFake({});
    await expect(provision(f.input, f.deps)).rejects.toThrow(
      /`HQ_GIT_TOKEN` is not set/,
    );
    expect(f.sshScripts).toEqual([]);
  });

  it("teardown and purge remove the token file with the container", async () => {
    for (const down of [teardown, purge]) {
      const f = await tokenFake();
      await down(f.input, f.deps);
      const script = findScript(f, "down --remove-orphans");
      const rm = script.split("\n").find((l) => l.startsWith("rm -f "));
      expect(rm).toContain(`'${tokenFile}'`);
      // Removed before the folder, so the `rmdir` that follows finds it empty.
      expect(script.indexOf(rm!)).toBeLessThan(
        script.indexOf(`rmdir '${dir}'`),
      );
      expect(
        [...f.sshScripts.map((s) => s.script), ...f.logs].join("\n"),
      ).not.toContain(TOKEN);
    }
  });

  it("a host that names no token writes none and removes one a previous spec left", async () => {
    const f = await containerFake();
    await provision(f.input, f.deps);
    const script = findScript(f, "docker-compose.dev-alice.yml");
    expect(script).not.toContain(`cat > '${tokenFile}'`);
    expect(script).toContain(`rm -f '${tokenFile}'`);
    expect(
      heredocFile(script, `${dir}/docker-compose.dev-alice.yml`),
    ).not.toContain(GIT_TOKEN_PATH);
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
      expect(heredocFile(script, `${file}.tmp`)).toBe(`${TOKEN}\n`);
      expect(script).toContain(`chmod 0600 '${file}.tmp'`);
      expect(script).toContain(`install_mv '${file}' && M=1`);
    }
    const compose = heredocFile(
      script,
      `${dir}/docker-compose.dev-alice.yml.tmp`,
    );
    expect(compose).not.toContain(TOKEN);
    const doc = yaml.parse(compose.replace(/^#.*\n/gm, "")) as {
      services: Record<string, { volumes?: string[] }>;
    };
    for (const [name, svc] of Object.entries(doc.services)) {
      const mounts = (svc.volumes ?? []).filter((v) =>
        v.endsWith(`:${GIT_TOKEN_PATH}:ro`),
      );
      expect(mounts).toEqual(
        ["hello", "other"].includes(name)
          ? [`${dir}/${name}/git-token:${GIT_TOKEN_PATH}:ro`]
          : [],
      );
    }
    let rest = script;
    for (const svc of ["hello", "other"])
      rest = rest.replace(heredocFile(rest, `${dir}/${svc}/git-token.tmp`), "");
    expect(
      [
        rest,
        ...f.sshScripts.map((s) => s.script).filter((s) => s !== script),
        ...f.logs,
        JSON.stringify(f.calls),
      ].join("\n"),
    ).not.toContain(TOKEN);
  });

  it("a host that names no token removes a member's token file and recreates that member", async () => {
    const f = await containerFake();
    await provisionPod(podInputFor(f), f.deps);
    const script = findScript(f, "pod-selected=");
    expect(script).not.toContain("git-token.tmp");
    expect(script).toContain(
      `if [ -f '${dir}/hello/git-token' ]; then rm -f '${dir}/hello/git-token'; M=1; fi`,
    );
  });
});
