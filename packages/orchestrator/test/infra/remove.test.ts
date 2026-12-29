import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { SstRunner } from "../../src/infra/driver.js";
import { RemovalRefusedError, removeStage } from "../../src/infra/remove.js";
import { memoryOutputsStore } from "../helpers/memory-stores.js";
import { openRepoInfra } from "../../src/infra/repo.js";
import { fakeFetch, type Route } from "../helpers/fake-fetch.js";

/**
 * `orchestrator infra remove` empties a stage's buckets before it deletes the stage, so a stage that
 * holds objects is removed with nobody at the keyboard. The binary and Cloudflare are faked.
 */
const PREVIEW = path.join(__dirname, "fixtures", "preview.config.ts");
const ACCOUNT = "1234567890abcdef1234567890abcdef";
const TOKEN = "state-token-value-123";
const env = {
  REPLICATOR_STATE_TOKEN: TOKEN,
  ORCHESTRATOR_WORKDIR: os.tmpdir(),
};

const BUCKET_TYPE = "cloudflare:index/r2Bucket:R2Bucket";

interface Fake {
  urn: string;
  type: string;
  protect?: boolean;
  retainOnDelete?: boolean;
}

/**
 * The binary: its checkpoint holds the given resources, and every verb is recorded in order. A removal does what
 * the real one was seen to do (4.17.2): it stops at a protected resource, and it drops a retained one from the
 * state while the cloud keeps it. `cloud` is what still exists.
 */
function binary(
  given: Fake[],
  o: { secrets?: string; stuck?: boolean; gone?: string[] } = {},
) {
  const verbs: string[] = [];
  let resources = given.map((r) => ({ ...r }));
  let cloud = given.map((r) => r.urn);
  const run: SstRunner = async (args, opts) => {
    verbs.push(args.slice(0, 2).join(" "));
    const done = { code: 0, stdout: "", stderr: "" };
    if (args[0] === "state" && args[1] === "export")
      return { ...done, stdout: JSON.stringify({ latest: { resources } }) };
    if (args[0] === "state" && args[1] === "edit") {
      const file = path.join(opts.cwd, "checkpoint.json");
      fs.writeFileSync(
        file,
        JSON.stringify({ version: 3, checkpoint: { latest: { resources } } }),
      );
      const [cmd, ...rest] = opts.env.EDITOR!.split(" ");
      execFileSync(cmd!, [...rest, file], { cwd: opts.cwd });
      resources = JSON.parse(fs.readFileSync(file, "utf8")).checkpoint.latest
        .resources;
    }
    if (args[0] === "refresh")
      resources = resources.filter((r) => !o.gone?.includes(r.urn));
    if (args[0] === "remove" && resources.some((r) => o.gone?.includes(r.urn)))
      return { code: 1, stdout: "", stderr: "Error: 404 Not Found (10009)" };
    if (args[0] === "remove" && !o.stuck) {
      if (resources.some((r) => r.protect))
        return { code: 1, stdout: "", stderr: "Error: it is protected" };
      const kept = resources.filter((r) => r.retainOnDelete).map((r) => r.urn);
      cloud = cloud.filter((u) => kept.includes(u));
      resources = [];
    }
    if (args[0] === "secret" && args[1] === "list")
      return { ...done, stdout: o.secrets ?? "" };
    return done;
  };
  return { run, verbs, cloud: () => cloud };
}

const bucket = (name: string) => ({
  urn: `urn:pulumi:pr-12::fixture-app::${BUCKET_TYPE}::${name}`,
  type: BUCKET_TYPE,
  id: name,
  custom: true,
  outputs: { name, accountId: ACCOUNT },
});

/** The Cloudflare token's own id, and an R2 bucket with two objects and one unfinished upload. */
function cloudflare(extra: Route[] = []) {
  const listed = `<ListBucketResult><IsTruncated>false</IsTruncated><Contents><Key>a</Key></Contents><Contents><Key>b</Key></Contents></ListBucketResult>`;
  const uploads = `<ListMultipartUploadsResult><Upload><Key>big</Key><UploadId>u1</UploadId></Upload></ListMultipartUploadsResult>`;
  return fakeFetch([
    ...extra,
    (c) =>
      c.url.endsWith("/user/tokens/verify")
        ? { body: { success: true, result: { id: "token-id" } } }
        : undefined,
    (c) =>
      c.method === "GET" && c.url.includes("uploads=")
        ? { body: uploads }
        : undefined,
    (c) =>
      c.method === "GET" && c.url.includes("list-type=2")
        ? { body: listed }
        : undefined,
    (c) =>
      c.method === "POST" && c.url.includes("delete=")
        ? { body: "<DeleteResult/>" }
        : undefined,
    (c) => (c.method === "DELETE" ? { status: 204, body: "" } : undefined),
  ]);
}

const open = (stage: string, run: SstRunner) =>
  openRepoInfra({
    config: PREVIEW,
    stage,
    env,
    run,
    outputsStore: memoryOutputsStore(ACCOUNT),
  });

describe("removeStage empties a bucket before the stage is deleted", () => {
  it("lists and deletes the objects, aborts the upload, and only then runs the remove verb", async () => {
    const b = binary([bucket("shop-pr-12")]);
    const cf = cloudflare();
    const lines: string[] = [];
    const infra = await open("pr-12", b.run);
    const line = await removeStage(
      infra,
      {},
      {
        env,
        fetch: cf.fetch,
        log: (l) => lines.push(l),
      },
    );
    expect(line).toBe(
      "fixture-app/pr-12 removed: 1 resource(s) deleted, none left",
    );
    // the bucket was read from the stage's own state, before anything was deleted
    expect(b.verbs.indexOf("state export")).toBeGreaterThan(-1);
    expect(b.verbs.indexOf("state export")).toBeLessThan(
      b.verbs.indexOf("remove --stage"),
    );
    const s3 = cf.calls.filter((c) => c.url.includes("r2.cloudflarestorage"));
    expect(s3.length).toBeGreaterThan(0);
    expect(
      s3.every((c) => c.url.startsWith(`https://${ACCOUNT}.r2.cloud`)),
    ).toBe(true);
    expect(
      s3.some((c) => c.method === "POST" && c.body?.includes("<Key>a")),
    ).toBe(true);
    expect(s3.find((c) => c.method === "DELETE")!.url).toContain(
      "/shop-pr-12/big?uploadId=u1",
    );
    // the S3 pair is derived from the state token: its id is the access key
    expect(s3[0]!.headers.authorization).toContain("Credential=token-id/");
    expect(lines.join("\n")).toContain("emptying the bucket shop-pr-12");
    // the token is never in a line the verb printed
    expect(lines.join("\n")).not.toContain(TOKEN);
  });

  it("a stage with no bucket is removed with no request to Cloudflare", async () => {
    const b = binary([
      {
        urn: "urn:pulumi:pr-12::fixture-app::cloudflare:index/zone:Zone::z",
        type: "cloudflare:index/zone:Zone",
      },
    ]);
    const cf = cloudflare();
    await removeStage(
      await open("pr-12", b.run),
      {},
      {
        env,
        fetch: cf.fetch,
      },
    );
    expect(cf.calls).toEqual([]);
    expect(b.verbs).toContain("remove --stage");
  });

  it("a token that gives no S3 credential is said so, and the removal goes on", async () => {
    const b = binary([bucket("shop-pr-12")]);
    const cf = fakeFetch([
      (c) =>
        c.url.endsWith("/tokens/verify")
          ? {
              status: 403,
              body: { success: false, errors: [{ code: 1, message: "no" }] },
            }
          : undefined,
    ]);
    const lines: string[] = [];
    await removeStage(
      await open("pr-12", b.run),
      {},
      {
        env,
        fetch: cf.fetch,
        log: (l) => lines.push(l),
      },
    );
    expect(lines.join("\n")).toMatch(/warning: .*shop-pr-12.* not emptied/);
    expect(b.verbs).toContain("remove --stage");
  });

  it("a bucket the credential reached but could not be emptied stops the removal before anything is deleted", async () => {
    const b = binary([bucket("shop-pr-12")]);
    const cf = fakeFetch([
      (c) =>
        c.url.endsWith("/user/tokens/verify")
          ? { body: { success: true, result: { id: "token-id" } } }
          : undefined,
      (c) =>
        c.url.includes("r2.cloudflarestorage")
          ? { status: 403, body: "<Error>AccessDenied</Error>" }
          : undefined,
    ]);
    await expect(
      removeStage(await open("pr-12", b.run), {}, { env, fetch: cf.fetch }),
    ).rejects.toThrow(/R2 list failed \(403\)/);
    expect(b.verbs).not.toContain("remove --stage");
  });
});

describe("removed means gone", () => {
  const SITE_TYPE = "cloudflare:index/pagesProject:PagesProject";
  const confirm = "remove production";
  const production = () => [
    { ...bucket("shop"), protect: true, retainOnDelete: true },
    {
      urn: `urn:pulumi:production::fixture-app::${SITE_TYPE}::site`,
      type: SITE_TYPE,
      retainOnDelete: true,
      outputs: { name: "shop-site", accountId: ACCOUNT },
    },
  ];
  const site = (deployments: string[]): Route[] => [
    (c) => {
      if (!c.url.includes("/pages/projects/shop-site")) return undefined;
      const id = /deployments\/([^?]+)/.exec(c.url)?.[1];
      if (c.method === "DELETE") {
        deployments.splice(deployments.indexOf(id!), 1);
        return { body: { success: true } };
      }
      return c.url.includes("/deployments")
        ? { body: { result: deployments.map((x) => ({ id: x })) } }
        : { body: { result: { canonical_deployment: { id: "live" } } } };
    },
  ];

  it("a protected stage loses its marks, its objects and its old deployments, and then every resource", async () => {
    const b = binary(production());
    const deployments = ["live", "old-1", "old-2"];
    const cf = cloudflare(site(deployments));
    const lines: string[] = [];
    const line = await removeStage(
      await open("production", b.run),
      { confirm },
      { env, fetch: cf.fetch, log: (l) => lines.push(l) },
    );
    expect(b.cloud()).toEqual([]);
    expect(deployments).toEqual(["live"]);
    expect(line).toBe(
      "fixture-app/production removed: 2 resource(s) deleted, none left",
    );
    expect(b.verbs.filter((v) => !v.startsWith("secret"))).toEqual([
      "install --config",
      "state export",
      "refresh --stage",
      "state export",
      "state edit",
      "remove --stage",
      "state export",
    ]);
    expect(lines.join("\n")).toMatch(/stored secrets .* are kept/);
    expect(lines.join("\n")).toMatch(/still declares production/);
  });

  it("a resource someone already deleted by hand does not stop the removal", async () => {
    const [shop, website] = production();
    const b = binary([shop!, website!], { gone: [shop!.urn] });
    const cf = cloudflare(site(["live"]));
    const lines: string[] = [];
    const line = await removeStage(
      await open("production", b.run),
      { confirm },
      { env, fetch: cf.fetch, log: (l) => lines.push(l) },
    );
    expect(line).toContain("1 resource(s) deleted, none left");
    expect(lines).toContain("1 resource(s) were already gone");
    // a bucket that is gone is not emptied
    expect(cf.calls.some((c) => c.url.includes("r2.cloudflare"))).toBe(false);
  });

  it("without the exact confirmation it lists what would go and changes nothing", async () => {
    for (const typed of [undefined, "remove", "remove staging", "*"]) {
      const b = binary(production());
      const cf = cloudflare();
      const failed = removeStage(
        await open("production", b.run),
        { confirm: typed },
        { env, fetch: cf.fetch },
      );
      await expect(failed).rejects.toThrow(RemovalRefusedError);
      await expect(failed).rejects.toThrow(
        /holds 2 resource\(s\)[^]*R2Bucket shop[^]*PagesProject site[^]*--confirm "remove production"/,
      );
      expect(cf.calls).toEqual([]);
      expect(b.verbs).not.toContain("refresh --stage");
      expect(b.verbs).not.toContain("state edit");
      expect(b.verbs).not.toContain("remove --stage");
    }
  });

  it("a kind the organisation protects stops the removal, confirmed or not", async () => {
    const b = binary(production());
    await expect(
      removeStage(await open("production", b.run), {
        confirm,
        policy: { protectedKinds: ["bucket"] },
      }),
    ).rejects.toThrow(/protected-kind[^]*shop/);
    expect(b.verbs).not.toContain("remove --stage");
  });

  it("a resource the state still holds afterwards is a failure that names it", async () => {
    const b = binary([bucket("shop-pr-12")], { stuck: true });
    await expect(
      removeStage(
        await open("pr-12", b.run),
        {},
        {
          env,
          fetch: cloudflare().fetch,
        },
      ),
    ).rejects.toThrow(/not gone: 1 resource\(s\) are left[^]*shop-pr-12/);
  });

  it("deletes the stage's own stored secrets only when asked, never the shared ones", async () => {
    const secrets =
      "# fallback\nSharedKey=a\n\n# fixture-app/production\nOwnKey=b\n";
    for (const withSecrets of [false, true]) {
      const names: string[] = [];
      const b = binary(production(), { secrets });
      const run: SstRunner = (args, opts) => {
        if (args[1] === "remove") names.push(args[2]!);
        return b.run(args, opts);
      };
      await removeStage(
        await open("production", run),
        { confirm, withSecrets },
        { env, fetch: cloudflare(site(["live"])).fetch },
      );
      expect(names).toEqual(withSecrets ? ["OwnKey"] : []);
    }
  });
});
