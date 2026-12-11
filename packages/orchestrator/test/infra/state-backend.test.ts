import { stateFor, STATE_TOKEN_ENV } from "../../src/infra/state.js";
import { stateBackend } from "../../src/host/engine.js";
import { freshSpec } from "../helpers/specs.js";
import { HostSpecSchema } from "../../src/schema/host.js";
import { infraForHost } from "../../src/infra/index.js";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

/**
 * The state seam's contract: every verb gets its backend, and the home the
 * binary opens, from `stateFor` and reads nothing else off the spec.
 */
describe("stateFor", () => {
  const spec = freshSpec();
  const rep = spec.state.orchestrator!;

  it("a Cloudflare-backed spec: home cloudflare, stack <app>/<host id>, the bucket URL without any credential", () => {
    const state = stateFor(spec, {});
    expect(state.kind).toBe("orchestrator");
    expect(state.home).toBe("cloudflare");
    expect(state.app).toBe(rep.app);
    expect(state.stage).toBe(spec.id);
    expect(state.stackName).toBe(`${rep.app}/${spec.id}`);
    expect(state.backendUrl).toBe(`r2://${rep.accountId}/sst-state`);
    expect(state.describe()).toContain(rep.accountId!.slice(0, 6));
  });

  it("the credential is read only when asked: env() needs the state token and hands the home exactly its two variables", () => {
    const state = stateFor(spec, {});
    expect(() => state.env()).toThrow(new RegExp(STATE_TOKEN_ENV));
    expect(stateFor(spec, { [STATE_TOKEN_ENV]: "tok" }).env()).toEqual({
      CLOUDFLARE_API_TOKEN: "tok",
      CLOUDFLARE_DEFAULT_ACCOUNT_ID: rep.accountId!,
    });
  });

  it("a local spec: home local, no account, no token, state in the user's config folder", () => {
    const local = {
      ...spec,
      state: {
        provider: "orchestrator" as const,
        orchestrator: { backend: "local" as const, app: rep.app },
      },
    };
    const state = stateFor(local, { XDG_CONFIG_HOME: "/srv/cfg" });
    expect(state.home).toBe("local");
    expect(state.stackName).toBe(`${rep.app}/${spec.id}`);
    expect(state.backendUrl).toBe("file:///srv/cfg/sst/state");
    expect(state.env()).toEqual({});
    expect(state.describe()).toContain("this machine");
    expect(stateFor(local, {}).backendUrl).toMatch(/\/\.config\/sst\/state$/);
  });

  it("an aws spec: home aws, the region as the only environment it adds, no account, no token", () => {
    const aws = {
      ...spec,
      state: {
        provider: "orchestrator" as const,
        orchestrator: {
          backend: "aws" as const,
          app: rep.app,
          region: "eu-west-1",
        },
      },
    };
    const state = stateFor(aws, {});
    expect(state.home).toBe("aws");
    expect(state.stackName).toBe(`${rep.app}/${spec.id}`);
    expect(state.backendUrl).toBe("aws://eu-west-1");
    expect(state.env()).toEqual({
      AWS_REGION: "eu-west-1",
      AWS_DEFAULT_REGION: "eu-west-1",
    });
    expect(state.describe()).toContain("eu-west-1");
  });

  it("the host engine's stateBackend is the same factory", () => {
    expect(stateBackend(spec, {}).stackName).toBe(stateFor(spec, {}).stackName);
  });

  describe("the schema's rules for the two homes", () => {
    const parse = (orchestrator: Record<string, unknown>) =>
      HostSpecSchema.safeParse({
        ...JSON.parse(JSON.stringify(spec)),
        state: { provider: "orchestrator", orchestrator },
      });
    const messages = (r: ReturnType<typeof parse>) =>
      r.success ? [] : r.error.issues.map((i) => i.message);

    it("a bucket needs its account and a folder refuses one", () => {
      expect(parse({ app: "a", accountId: rep.accountId }).success).toBe(true);
      expect(parse({ app: "a", backend: "local" }).success).toBe(true);
      expect(
        parse({ app: "a", backend: "aws", region: "eu-west-1" }).success,
      ).toBe(true);
      expect(messages(parse({ app: "a", backend: "aws" })).join()).toContain(
        "`state.orchestrator.backend: aws` needs `region`",
      );
      expect(
        messages(
          parse({ app: "a", backend: "local", region: "eu-west-1" }),
        ).join(),
      ).toContain("`region` belongs to `state.orchestrator.backend: aws`");
      expect(
        messages(
          parse({
            app: "a",
            backend: "aws",
            region: "us-east-1",
            accountId: rep.accountId,
          }),
        ).join(),
      ).toContain("keeps the state in your AWS account");
      expect(messages(parse({ app: "a" })).join()).toContain(
        "`state.orchestrator.backend: cloudflare` needs `accountId`",
      );
      expect(
        messages(
          parse({ app: "a", backend: "local", accountId: rep.accountId }),
        ).join(),
      ).toContain("keeps the state in a folder");
    });
  });

  describe("the folder a secret verb runs in", () => {
    const local = {
      ...spec,
      state: {
        provider: "orchestrator" as const,
        orchestrator: { backend: "local" as const, app: rep.app },
      },
    };
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "state-verbs-"));
    afterAll(() => fs.rmSync(base, { recursive: true, force: true }));

    it("a folder home gets an inert entry in its own folder: no program module, no provider, never the program's folder", () => {
      const prev = process.env.ORCHESTRATOR_WORKDIR;
      process.env.ORCHESTRATOR_WORKDIR = base;
      try {
        infraForHost(local, stateFor(local, process.env));
      } finally {
        if (prev === undefined) delete process.env.ORCHESTRATOR_WORKDIR;
        else process.env.ORCHESTRATOR_WORKDIR = prev;
      }
      const dir = path.join(
        base,
        "orchestrator",
        rep.app,
        `${spec.id}-secrets`,
      );
      const entry = fs.readFileSync(path.join(dir, "sst.config.ts"), "utf8");
      expect(entry).toContain('home: "local"');
      expect(entry).toContain("providers: {}");
      expect(entry).not.toContain("host-entry");
      expect(entry).not.toContain("clanker-input.json");
      expect(
        fs.existsSync(path.join(base, "orchestrator", rep.app, spec.id)),
      ).toBe(false);
    });
  });
});
