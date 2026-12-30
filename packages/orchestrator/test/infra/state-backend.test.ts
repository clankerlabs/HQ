import {
  folderStateRoot,
  stateFor,
  STATE_TOKEN_ENV,
} from "../../src/infra/state.js";
import { stateBackend } from "../../src/host/engine.js";
import { freshSpec } from "../helpers/specs.js";
import { HostSpecSchema } from "../../src/schema/host.js";
import { infraForHost } from "../../src/infra/index.js";
import { createHash } from "node:crypto";
import { fakeFetch } from "../helpers/fake-fetch.js";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

/**
 * The state seam's contract: every verb gets its backend from `stateFor` and reads nothing else off the spec.
 */
describe("stateFor", () => {
  const spec = freshSpec();
  const rep = spec.state;

  it("a Cloudflare-backed spec: stack <app>/<host id>, the bucket URL without any credential", () => {
    const state = stateFor(spec, {});
    expect(state.kind).toBe("orchestrator");
    expect(state.backend).toBe("r2");
    expect(state.app).toBe(rep.app);
    expect(state.stage).toBe(spec.id);
    expect(state.stackName).toBe(`${rep.app}/${spec.id}`);
    expect(state.backendUrl).toBe(`r2://${rep.accountId}/hq-state`);
    expect(state.describe()).toContain(rep.accountId!.slice(0, 6));
  });

  it("the credential is read only when asked: env() needs the state token and hands the providers exactly its two variables", () => {
    const state = stateFor(spec, {});
    expect(() => state.env()).toThrow(new RegExp(STATE_TOKEN_ENV));
    expect(stateFor(spec, { [STATE_TOKEN_ENV]: "tok" }).env()).toEqual({
      CLOUDFLARE_API_TOKEN: "tok",
      CLOUDFLARE_DEFAULT_ACCOUNT_ID: rep.accountId!,
    });
  });

  it("the one token opens the bucket: its id and the hash of its text are the key, given under a profile of its own", async () => {
    const cf = fakeFetch([
      (c) =>
        c.url.endsWith("/user/tokens/verify")
          ? { body: { success: true, result: { id: "token-id" } } }
          : undefined,
      (c) =>
        c.url.endsWith("/tokens/verify")
          ? { status: 401, body: { success: false } }
          : undefined,
    ]);
    const home = await stateFor(spec, {
      [STATE_TOKEN_ENV]: "tok",
      AWS_CONFIG_FILE: "/nowhere",
    }).engine({ fetch: cf.fetch as unknown as typeof fetch });
    const url = new URL(home.url);
    expect(url.host).toBe("hq-state");
    expect(url.searchParams.get("endpoint")).toBe(
      `https://${rep.accountId}.r2.cloudflarestorage.com`,
    );
    expect(url.searchParams.get("profile")).toBe("hq-state");
    expect(home.url).not.toContain("tok");
    expect(JSON.parse(home.env.HQ_STATE_CREDENTIALS!)).toEqual({
      Version: 1,
      AccessKeyId: "token-id",
      SecretAccessKey: createHash("sha256").update("tok").digest("hex"),
    });
    // The file names where the key is; it does not hold it.
    const config = fs.readFileSync(home.env.AWS_CONFIG_FILE!, "utf8");
    expect(config).toContain("[profile hq-state]");
    expect(config).not.toContain("token-id");
  });

  it("a token Cloudflare does not know is said so, without the token", async () => {
    const cf = fakeFetch([() => ({ status: 403, body: { success: false } })]);
    const failed = await stateFor(spec, { [STATE_TOKEN_ENV]: "TOKEN-CANARY" })
      .engine({ fetch: cf.fetch as unknown as typeof fetch })
      .catch((e: Error) => e.message);
    expect(failed).toMatch(/the token is active and belongs to the account/);
    expect(failed).not.toContain("TOKEN-CANARY");
  });

  const folderSpec = (backend: "file" | "ephemeral") => ({
    ...spec,
    state: { backend, app: rep.app },
  });

  it("a file spec: no account, no token, state in the user's data folder (XDG)", () => {
    const state = stateFor(folderSpec("file"), { XDG_DATA_HOME: "/srv/data" });
    expect(state.backend).toBe("file");
    expect(state.stackName).toBe(`${rep.app}/${spec.id}`);
    expect(state.backendUrl).toBe("file:///srv/data/hq/state");
    expect(state.describe()).toContain("this machine's data folder");
    expect(stateFor(folderSpec("file"), {}).backendUrl).toBe(
      `file://${path.join(os.homedir(), ".local", "share", "hq", "state")}`,
    );
    // A relative value is not a base directory (the specification): the default is used.
    expect(
      stateFor(folderSpec("file"), { XDG_DATA_HOME: "rel/data" }).backendUrl,
    ).toBe(stateFor(folderSpec("file"), {}).backendUrl);
  });

  it("an ephemeral spec: a folder in the runtime folder, else the temporary folder per user", () => {
    const state = stateFor(folderSpec("ephemeral"), {
      XDG_RUNTIME_DIR: "/run/user/1000",
      XDG_DATA_HOME: "/srv/data",
    });
    expect(state.backend).toBe("ephemeral");
    expect(state.backendUrl).toBe("file:///run/user/1000/hq/state");
    expect(state.describe()).toContain("ephemeral");
    expect(state.describe()).toContain("hq state export");
    expect(
      folderStateRoot(
        "ephemeral",
        {},
        { tmpdir: () => "/tmp", uid: () => "1001" },
      ),
    ).toBe("/tmp/hq-1001/state");
  });

  describe("a folder home on disk", () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "state-folder-"));
    afterAll(() => fs.rmSync(base, { recursive: true, force: true }));

    it("the folder is made private, once, and nothing of it is in the program's environment", async () => {
      const state = stateFor(folderSpec("file"), {
        XDG_DATA_HOME: path.join(base, "data"),
      });
      const root = path.join(base, "data", "hq", "state");
      for (let i = 0; i < 2; i++)
        expect(await state.engine({})).toEqual({
          url: `file://${root}`,
          env: {},
        });
      expect(state.env()).toEqual({});
      expect(fs.statSync(root).mode & 0o777).toBe(0o700);
    });

    it("a state folder that is a symbolic link or open to others is refused", async () => {
      const data = path.join(base, "evil");
      fs.mkdirSync(path.join(data, "hq"), { recursive: true });
      fs.symlinkSync(os.tmpdir(), path.join(data, "hq", "state"));
      await expect(
        stateFor(folderSpec("file"), { XDG_DATA_HOME: data }).engine({}),
      ).rejects.toThrow(/is a symbolic link/);
      const open = path.join(base, "open");
      fs.mkdirSync(path.join(open, "hq", "state"), { recursive: true });
      fs.chmodSync(path.join(open, "hq", "state"), 0o777);
      await expect(
        stateFor(folderSpec("file"), { XDG_DATA_HOME: open }).engine({}),
      ).rejects.toThrow(/writable by others/);
    });

    it("the objects of a folder home are the files of that folder", async () => {
      const state = stateFor(folderSpec("ephemeral"), {
        XDG_RUNTIME_DIR: path.join(base, "run"),
      });
      fs.mkdirSync(path.join(base, "run"), { mode: 0o700 });
      const objects = state.objects({});
      await objects.put(`secret/${rep.app}/${spec.id}`, Buffer.from("{}"));
      const file = path.join(
        base,
        "run",
        "hq",
        "state",
        "secret",
        rep.app,
        spec.id,
      );
      expect(fs.readFileSync(file, "utf8")).toBe("{}");
      expect(fs.statSync(file).mode & 0o777).toBe(0o600);
      expect(await objects.list(`secret/${rep.app}/`)).toMatchObject([
        { key: `secret/${rep.app}/${spec.id}` },
      ]);
    });
  });

  it("an S3 spec: the owner's bucket, the region as the only environment it adds, no account, no token", () => {
    const aws = {
      ...spec,
      state: {
        backend: "s3" as const,
        app: rep.app,
        region: "eu-west-1",
        bucket: "acme-state",
      },
    };
    const state = stateFor(aws, {});
    expect(state.stackName).toBe(`${rep.app}/${spec.id}`);
    expect(state.backendUrl).toBe("s3://acme-state?region=eu-west-1");
    expect(state.env()).toEqual({
      AWS_REGION: "eu-west-1",
      AWS_DEFAULT_REGION: "eu-west-1",
    });
    expect(state.describe()).toContain("eu-west-1");
    expect(state.backend).toBe("s3");
    expect(state.objects({}).where).toContain("acme-state");
  });

  it("the host engine's stateBackend is the same factory", () => {
    expect(stateBackend(spec, {}).stackName).toBe(stateFor(spec, {}).stackName);
  });

  describe("the schema's rules for the homes", () => {
    const parse = (state: Record<string, unknown>) =>
      HostSpecSchema.safeParse({
        ...JSON.parse(JSON.stringify(spec)),
        state,
      });
    const messages = (r: ReturnType<typeof parse>) =>
      r.success ? [] : r.error.issues.map((i) => i.message);

    it("a bucket needs its account and a folder refuses one", () => {
      expect(parse({ app: "a", accountId: rep.accountId }).success).toBe(true);
      expect(parse({ app: "a", backend: "file" }).success).toBe(true);
      expect(parse({ app: "a", backend: "ephemeral" }).success).toBe(true);
      expect(
        messages(
          parse({ app: "a", backend: "ephemeral", accountId: rep.accountId }),
        ).join(),
      ).toContain("`state.backend: ephemeral` keeps the state in a folder");
      expect(
        parse({
          app: "a",
          backend: "s3",
          region: "eu-west-1",
          bucket: "acme-state",
        }).success,
      ).toBe(true);
      expect(
        messages(
          parse({ app: "a", backend: "s3", region: "eu-west-1" }),
        ).join(),
      ).toContain("`bucket`");
      expect(messages(parse({ app: "a", backend: "s3" })).join()).toContain(
        "`state.backend: s3` needs `region`",
      );
      expect(
        messages(
          parse({ app: "a", backend: "file", region: "eu-west-1" }),
        ).join(),
      ).toContain("`region` belongs to `state.backend: s3`");
      expect(
        messages(
          parse({
            app: "a",
            backend: "s3",
            region: "us-east-1",
            accountId: rep.accountId,
          }),
        ).join(),
      ).toContain("keeps the state in your AWS account");
      expect(messages(parse({ app: "a" })).join()).toContain(
        "`state.backend: r2` needs `accountId`",
      );
      expect(
        messages(
          parse({ app: "a", backend: "file", accountId: rep.accountId }),
        ).join(),
      ).toContain("keeps the state in a folder");
    });
  });

  it("a verb that runs no program works in a folder of its own, beside the program's", () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "state-verbs-"));
    const prev = process.env.ORCHESTRATOR_WORKDIR;
    process.env.ORCHESTRATOR_WORKDIR = base;
    try {
      infraForHost(stateFor(folderSpec("file"), {}));
      const app = path.join(base, "orchestrator", rep.app);
      expect(fs.readdirSync(app)).toEqual([`${spec.id}-state`]);
      expect(fs.readdirSync(path.join(app, `${spec.id}-state`))).toEqual([
        "Pulumi.yaml",
      ]);
    } finally {
      if (prev === undefined) delete process.env.ORCHESTRATOR_WORKDIR;
      else process.env.ORCHESTRATOR_WORKDIR = prev;
      fs.rmSync(base, { recursive: true, force: true });
    }
  });
});
