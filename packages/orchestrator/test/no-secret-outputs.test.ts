import * as fs from "node:fs";
import * as path from "node:path";
import * as pulumi from "@pulumi/pulumi";
import {
  installMocks,
  runProgram,
  resolve,
} from "./helpers/host-pulumi-mock.js";
import {
  freshSpec,
  LEAK_CANARIES,
  loadSpec,
  REPO_ROOT,
  TEST_SECRETS,
} from "./helpers/specs.js";
import { buildHostProgram, OUTPUT_ALLOW_LIST } from "../src/program.js";
import { HostSpecSchema } from "../src/schema/host.js";

/**
 * NO SECRET OUTPUTS. A program that exports `pulumi.secret(...)` outputs lets
 * a workflow `stack output --show-secrets` its way to every credential;
 * `hostref.ts`'s `stack:` form reads `hostSpec` WITHOUT `--show-secrets`
 * precisely because this program guarantees there is nothing secret to show. Three checks:
 * the source never calls `pulumi.secret(` on an output, the output KEYS are
 * exactly the allow-list, and no output VALUE is secret or contains a
 * resolved secret.
 */
const SRC = path.join(__dirname, "..", "src");
/** The example spec every copy carries: a host with a `gateway:` block, whose zone id is resolved on the runner. */
const EXAMPLE = path.join(REPO_ROOT, "examples", ".hq", "hosts", "acme.yml");
const ZONES = { "dev.example.com": "zone-dev-example-com" };

function walk(dir: string): string[] {
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .flatMap((e) =>
      e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)],
    );
}

describe("no secret outputs", () => {
  beforeAll(() => installMocks());

  it("the allow-list is exactly serverIp, tunnelId, tailscaleHostname, hostSpec", () => {
    expect([...OUTPUT_ALLOW_LIST]).toEqual([
      "serverIp",
      "tunnelId",
      "tailscaleHostname",
      "hostSpec",
    ]);
  });

  it("program.ts never wraps an output in pulumi.secret(", () => {
    const text = fs.readFileSync(path.join(SRC, "program.ts"), "utf8");
    // Comments may mention it (they explain the rule); code may not.
    const code = text
      .split("\n")
      .filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l))
      .join("\n");
    expect(code).not.toMatch(/pulumi\.secret\(/);
  });

  it("the ONLY pulumi.secret( in the providers is the fresh tunnel secret input, never an export", () => {
    const hits: { file: string; line: string }[] = [];
    // The host program's own sources: the framework half (components/, a repository's
    // stored secrets) is a different program and is allowed to wrap its own values.
    const framework = new Set(["components"]);
    const hostFiles = fs
      .readdirSync(SRC, { withFileTypes: true })
      .filter((e) => !framework.has(e.name))
      .flatMap((e) =>
        e.isDirectory()
          ? walk(path.join(SRC, e.name))
          : [path.join(SRC, e.name)],
      );
    for (const f of hostFiles) {
      for (const l of fs.readFileSync(f, "utf8").split("\n")) {
        if (/pulumi\.secret\(/.test(l) && !/^\s*(\/\/|\*|\/\*)/.test(l))
          hits.push({ file: path.relative(SRC, f), line: l.trim() });
      }
    }
    expect(hits).toEqual([
      {
        file: "providers/ingress/cloudflare-tunnel.ts",
        line: "const tunnelSecret = pulumi.secret(secret.base64);",
      },
      // The images stage (runtime/compose/images.ts): the machine's proxy address may carry a password and
      // the CA build's script names the proxy, so both are secret INPUTS of the stage, never exports.
      {
        file: "runtime/compose/images.ts",
        line: "create: pulumi.secret(script),",
      },
      {
        file: "runtime/compose/images.ts",
        line: "update: pulumi.secret(script),",
      },
      {
        file: "runtime/compose/images.ts",
        line: "if (name in vars) proxyArgs[name] = pulumi.secret(vars[name]!);",
      },
      // A pod's stage (runtime/compose/program.ts): a container's environment holds the pod's
      // secrets, so the INPUT is secret in the state. The stage exports names only.
      {
        file: "runtime/compose/program.ts",
        line: "envs: secret ? pulumi.secret(envs) : envs,",
      },
      // A pod's stage on a cluster (runtime/kubernetes/program.ts): every Secret's data is the pod's
      // secrets (env files, references, files), so the INPUT is secret in the state. The stage
      // exports names only.
      {
        file: "runtime/kubernetes/program.ts",
        line: "const data = pulumi.secret(args.stringData as Record<string, string>);",
      },
    ]);
  });

  it.each([
    ["example", () => loadSpec(EXAMPLE)],
    ["fresh", () => freshSpec()],
  ])(
    "%s host: output keys ⊆ allow-list and no value is secret or leaks a credential",
    async (_label, spec) => {
      const { outputs } = await runProgram(
        buildHostProgram({
          spec: spec(),
          secrets: TEST_SECRETS,
          zoneIds: ZONES,
        }),
      );
      for (const key of Object.keys(outputs))
        expect(OUTPUT_ALLOW_LIST).toContain(key);
      for (const [key, value] of Object.entries(outputs)) {
        if (value === undefined) continue;
        if (pulumi.Output.isInstance(value)) {
          expect({ key, secret: await pulumi.isSecret(value) }).toEqual({
            key,
            secret: false,
          });
        }
        const text = JSON.stringify(
          await resolve(value as pulumi.Input<unknown>),
        );
        for (const canary of LEAK_CANARIES) expect(text).not.toContain(canary);
      }
    },
  );

  it("hostSpec round-trips through the host schema and holds only secret:NAME references", async () => {
    const { outputs } = await runProgram(
      buildHostProgram({
        spec: loadSpec(EXAMPLE),
        secrets: TEST_SECRETS,
        zoneIds: ZONES,
      }),
    );
    const spec = await resolve(outputs.hostSpec as pulumi.Input<unknown>);
    expect(HostSpecSchema.safeParse(spec).success).toBe(true);
    expect(JSON.stringify(spec)).toMatch(/secret:hetznerToken/);
  });
});
