import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { tempDir, assertParts } from "@clankerlabs/common/testing";
import {
  folderStateRoot,
  stateFor,
  STATE_TOKEN_ENV,
} from "../../src/infra/state.ts";
import { freshSpec } from "../helpers/specs.ts";
import { HostSpecSchema } from "../../src/schema/host.ts";
import { infraForHost } from "../../src/infra/index.ts";
import { fakeFetch } from "../helpers/fake-fetch.ts";

/**
 * The state seam's contract: every verb gets its backend from `stateFor` and reads nothing else off the spec.
 */
describe("stateFor", () => {
  const spec = freshSpec();
  const rep = spec.state;

  it("a Cloudflare-backed spec: stack <app>/<host id>, the bucket URL without any credential", () => {
    const state = stateFor(spec, {});
    assert.equal(state.kind, "orchestrator");
    assert.equal(state.backend, "r2");
    assert.equal(state.app, rep.app);
    assert.equal(state.stage, spec.id);
    assert.equal(state.stackName, `${rep.app}/${spec.id}`);
    assert.equal(state.backendUrl, `r2://${rep.accountId}/hq-state`);
    assert.ok(state.describe().includes(rep.accountId!.slice(0, 6)));
  });

  it("the credential is read only when asked: env() needs the state token and hands the providers exactly its two variables", () => {
    const state = stateFor(spec, {});
    assert.throws(() => state.env(), { message: new RegExp(STATE_TOKEN_ENV) });
    assert.deepEqual(stateFor(spec, { [STATE_TOKEN_ENV]: "tok" }).env(), {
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
    assert.equal(url.host, "hq-state");
    assert.equal(
      url.searchParams.get("endpoint"),
      `https://${rep.accountId}.r2.cloudflarestorage.com`,
    );
    assert.equal(url.searchParams.get("profile"), "hq-state");
    assert.ok(!home.url.includes("tok"), home.url);
    assert.deepEqual(JSON.parse(home.env.HQ_STATE_CREDENTIALS!), {
      Version: 1,
      AccessKeyId: "token-id",
      SecretAccessKey: createHash("sha256").update("tok").digest("hex"),
    });
    // The file names where the key is; it does not hold it.
    const config = fs.readFileSync(home.env.AWS_CONFIG_FILE!, "utf8");
    assert.ok(config.includes("[profile hq-state]"), config);
    assert.ok(!config.includes("token-id"), config);
  });

  it("a token Cloudflare does not know is said so, without the token", async () => {
    const cf = fakeFetch([() => ({ status: 403, body: { success: false } })]);
    const failed = await stateFor(spec, { [STATE_TOKEN_ENV]: "TOKEN-CANARY" })
      .engine({ fetch: cf.fetch as unknown as typeof fetch })
      .then(
        () => "accepted",
        (e: Error) => e.message,
      );
    assert.match(failed, /the token is active and belongs to the account/);
    assert.ok(!failed.includes("TOKEN-CANARY"));
  });

  const folderSpec = (backend: "file" | "ephemeral") => ({
    ...spec,
    state: { backend, app: rep.app },
  });

  it("a file spec: no account, no token, state in the user's data folder (XDG)", () => {
    const state = stateFor(folderSpec("file"), { XDG_DATA_HOME: "/srv/data" });
    assert.equal(state.backend, "file");
    assert.equal(state.stackName, `${rep.app}/${spec.id}`);
    assert.equal(state.backendUrl, "file:///srv/data/hq/state");
    assert.ok(state.describe().includes("this machine's data folder"));
    assert.equal(
      stateFor(folderSpec("file"), {}).backendUrl,
      `file://${path.join(os.homedir(), ".local", "share", "hq", "state")}`,
    );
    // A relative value is not a base directory (the specification): the default is used.
    assert.equal(
      stateFor(folderSpec("file"), { XDG_DATA_HOME: "rel/data" }).backendUrl,
      stateFor(folderSpec("file"), {}).backendUrl,
    );
  });

  it("an ephemeral spec: a folder in the runtime folder, else the temporary folder per user", () => {
    const state = stateFor(folderSpec("ephemeral"), {
      XDG_RUNTIME_DIR: "/run/user/1000",
      XDG_DATA_HOME: "/srv/data",
    });
    assert.equal(state.backend, "ephemeral");
    assert.equal(state.backendUrl, "file:///run/user/1000/hq/state");
    assert.ok(state.describe().includes("ephemeral"));
    assert.ok(state.describe().includes("hq state export"));
    assert.equal(
      folderStateRoot(
        "ephemeral",
        {},
        { tmpdir: () => "/tmp", uid: () => "1001" },
      ),
      "/tmp/hq-1001/state",
    );
  });

  describe("a folder home on disk", () => {
    const base = tempDir("state-folder-");
    after(() => fs.rmSync(base, { recursive: true, force: true }));

    it("the folder is made private, once, and nothing of it is in the program's environment", async () => {
      const state = stateFor(folderSpec("file"), {
        XDG_DATA_HOME: path.join(base, "data"),
      });
      const root = path.join(base, "data", "hq", "state");
      for (let i = 0; i < 2; i++)
        assert.deepEqual(await state.engine({}), {
          url: `file://${root}`,
          env: {},
        });
      assert.deepEqual(state.env(), {});
      assert.equal(fs.statSync(root).mode & 0o777, 0o700);
    });

    it("a state folder that is a symbolic link or open to others is refused", async () => {
      const data = path.join(base, "evil");
      fs.mkdirSync(path.join(data, "hq"), { recursive: true });
      fs.symlinkSync(os.tmpdir(), path.join(data, "hq", "state"));
      await assert.rejects(
        stateFor(folderSpec("file"), { XDG_DATA_HOME: data }).engine({}),
        { message: /is a symbolic link/ },
      );
      const open = path.join(base, "open");
      fs.mkdirSync(path.join(open, "hq", "state"), { recursive: true });
      fs.chmodSync(path.join(open, "hq", "state"), 0o777);
      await assert.rejects(
        stateFor(folderSpec("file"), { XDG_DATA_HOME: open }).engine({}),
        { message: /writable by others/ },
      );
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
      assert.equal(fs.readFileSync(file, "utf8"), "{}");
      assert.equal(fs.statSync(file).mode & 0o777, 0o600);
      assertParts(await objects.list(`secret/${rep.app}/`), [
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
    assert.equal(state.stackName, `${rep.app}/${spec.id}`);
    assert.equal(state.backendUrl, "s3://acme-state?region=eu-west-1");
    assert.deepEqual(state.env(), {
      AWS_REGION: "eu-west-1",
      AWS_DEFAULT_REGION: "eu-west-1",
    });
    assert.ok(state.describe().includes("eu-west-1"));
    assert.equal(state.backend, "s3");
    assert.ok(state.objects({}).where.includes("acme-state"));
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
      assert.equal(parse({ app: "a", accountId: rep.accountId }).success, true);
      assert.equal(parse({ app: "a", backend: "file" }).success, true);
      assert.equal(parse({ app: "a", backend: "ephemeral" }).success, true);
      assert.ok(
        messages(
          parse({ app: "a", backend: "ephemeral", accountId: rep.accountId }),
        )
          .join()
          .includes("`state.backend: ephemeral` keeps the state in a folder"),
      );
      assert.equal(
        parse({
          app: "a",
          backend: "s3",
          region: "eu-west-1",
          bucket: "acme-state",
        }).success,
        true,
      );
      assert.ok(
        messages(parse({ app: "a", backend: "s3", region: "eu-west-1" }))
          .join()
          .includes("`bucket`"),
      );
      assert.ok(
        messages(parse({ app: "a", backend: "s3" }))
          .join()
          .includes("`state.backend: s3` needs `region`"),
      );
      assert.ok(
        messages(parse({ app: "a", backend: "file", region: "eu-west-1" }))
          .join()
          .includes("`region` belongs to `state.backend: s3`"),
      );
      assert.ok(
        messages(
          parse({
            app: "a",
            backend: "s3",
            region: "us-east-1",
            accountId: rep.accountId,
          }),
        )
          .join()
          .includes("keeps the state in your AWS account"),
      );
      assert.ok(
        messages(parse({ app: "a" }))
          .join()
          .includes("`state.backend: r2` needs `accountId`"),
      );
      assert.ok(
        messages(parse({ app: "a", backend: "file", accountId: rep.accountId }))
          .join()
          .includes("keeps the state in a folder"),
      );
    });
  });

  it("a verb that runs no program works in a folder of its own, beside the program's", () => {
    const base = tempDir("state-verbs-");
    const prev = process.env.ORCHESTRATOR_WORKDIR;
    process.env.ORCHESTRATOR_WORKDIR = base;
    try {
      infraForHost(stateFor(folderSpec("file"), {}));
      const app = path.join(base, "orchestrator", rep.app);
      assert.deepEqual(fs.readdirSync(app), [`${spec.id}-state`]);
      assert.deepEqual(fs.readdirSync(path.join(app, `${spec.id}-state`)), [
        "Pulumi.yaml",
      ]);
    } finally {
      if (prev === undefined) delete process.env.ORCHESTRATOR_WORKDIR;
      else process.env.ORCHESTRATOR_WORKDIR = prev;
      fs.rmSync(base, { recursive: true, force: true });
    }
  });
});
