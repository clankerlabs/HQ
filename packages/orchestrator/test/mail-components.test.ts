import assert from "node:assert/strict";
import { after, before, describe, it, mock } from "node:test";
import * as fs from "node:fs";
import * as path from "node:path";
import * as pulumi from "@pulumi/pulumi";
import { tempDir, assertParts } from "@clankerlabs/common/testing";
import { resolve, runProgram } from "./helpers/pulumi-monitor.ts";
import { orchestrator } from "../src/index.ts";
import {
  FRAMEWORK_ROOT_ENV,
  MAIL_SERVICE_OUTPUTS,
  checkMailServiceArgs,
  mailServiceModule,
  type MailServiceArgs,
} from "../src/components/mail-service.ts";
import {
  checkLists,
  mailServiceEdges,
  mailServiceFrom,
  type MailServiceRef,
} from "../src/components/mail-client.ts";
import { parseRecord, type ListDefinition } from "../src/mail/contract.ts";
import {
  open,
  sealingKeyFromSeed,
  seedFrom,
  sha256Hex,
} from "../src/mail/crypto.ts";
import { installMocks } from "./helpers/pulumi-mock.ts";

// The service uploads the module the framework ships; a stand-in keeps this suite
// independent of the bundle's build (its own test pins that file).
const root = tempDir("mail-root-");
fs.mkdirSync(path.join(root, "mail"));
fs.writeFileSync(
  path.join(root, "mail", "service.mjs"),
  "export default {};\n",
);
const previousRoot = process.env[FRAMEWORK_ROOT_ENV];

before(async () => {
  process.env[FRAMEWORK_ROOT_ENV] = root;
  await installMocks();
});
after(() => {
  if (previousRoot === undefined) delete process.env[FRAMEWORK_ROOT_ENV];
  else process.env[FRAMEWORK_ROOT_ENV] = previousRoot;
  fs.rmSync(root, { recursive: true, force: true });
});

const serviceArgs: MailServiceArgs = {
  accountId: "acct",
  scriptName: "lab-mail",
  hostname: "mail.example.com",
  zoneId: "zone-lab",
  from: "no-reply@mail.example.com",
  outbound: { provider: "cloudflare" },
  inbound: { zoneId: "zone-lab", domain: "in.example.com" },
};

const FORM = {
  fields: [
    { name: "name", type: "text" as const, required: true },
    { name: "email", type: "email" as const, required: true },
  ],
  workEmail: true,
};

/** A service ref as a client reads it (plain strings from `ctx.output`). */
function ref(over: Partial<MailServiceRef> = {}): MailServiceRef {
  return {
    mailUrl: "https://mail.example.com",
    mailScriptName: "lab-mail",
    mailRegistryId: "registry-1",
    mailWebhookPublicKey: "pub",
    mailSealPublicKey: "",
    mailInboundDomain: "in.example.com",
    mailInboundZoneId: "zone-lab",
    ...over,
  };
}

describe("MailService", () => {
  it("declares the Worker, registry, Durable Object, domain and inbound routing, with public keys as outputs", async () => {
    const { outputs, run } = await runProgram(async () => {
      const s = new orchestrator.MailService("mail", serviceArgs);
      return { ...s.outputs };
    });
    const types = run.resources.map((r) => r.type);
    assert.deepEqual(
      [
        "cloudflare:index/workersKvNamespace:WorkersKvNamespace",
        "cloudflare:index/workersScript:WorkersScript",
        "cloudflare:index/workersCustomDomain:WorkersCustomDomain",
        "cloudflare:index/emailRoutingDns:EmailRoutingDns",
      ].filter((x) => !types.includes(x)),
      [],
    );
    // No per-client rule on the service: clients add their own.
    assert.ok(
      !types.includes("cloudflare:index/emailRoutingRule:EmailRoutingRule"),
    );
    assert.equal(run.byName("mail-registry").protect, true);
    assertParts(run.byName("mail-inbound-dns").inputs, {
      zoneId: "zone-lab",
      name: "in.example.com",
    });
    const script = run.resources.find(
      (r) => r.type === "cloudflare:index/workersScript:WorkersScript",
    )!;
    assert.match(script.name, /-script-durable$/);
    const settled: Record<string, unknown> = {};
    for (const k of MAIL_SERVICE_OUTPUTS)
      settled[k] = await resolve(outputs[k]);
    assert.deepEqual(
      Object.keys(settled).sort(),
      [...MAIL_SERVICE_OUTPUTS].sort(),
    );
    assert.equal(settled.mailUrl, "https://mail.example.com");
    assert.equal(settled.mailInboundDomain, "in.example.com");
    assert.match(String(settled.mailWebhookPublicKey), /^[A-Za-z0-9_-]{43}$/);
    assert.match(String(settled.mailSealPublicKey), /^[A-Za-z0-9_-]{43}$/);
  });

  it("refuses a configuration that cannot work, naming the field", () => {
    const bad = (o: Partial<MailServiceArgs>) => () =>
      checkMailServiceArgs({ ...serviceArgs, ...o });
    assert.throws(bad({ from: "not-an-address" }), { message: /`from`/ });
    assert.throws(
      bad({
        outbound: {
          provider: "aws-ses",
          region: "europe",
          accessKeyId: "a",
          secretAccessKey: "b",
        },
      }),
      { message: /region/ },
    );
    assert.throws(
      bad({ outbound: { provider: "http", preset: "generic", token: "t" } }),
      { message: /url/ },
    );
    assert.throws(bad({ maxima: { sendsPerDay: 0 } }), { message: /maxima/ });
  });

  it("finds the shipped module through the engine's variable", () => {
    assert.equal(
      mailServiceModule({ [FRAMEWORK_ROOT_ENV]: "/fw" }),
      "/fw/mail/service.mjs",
    );
  });
});

describe("MailClient", () => {
  it("registers a parseable entry with only the token's hash, its alias and its inbound rule", async () => {
    const svcSeal = await sealingKeyFromSeed(await seedFrom("svc-seal"));
    const { outputs, run } = await runProgram(async () => {
      const c = new orchestrator.MailClient("mail", {
        accountId: "acct",
        app: "acme",
        stage: "production",
        service: ref({ mailSealPublicKey: svcSeal.publicKey }),
        displayName: "Acme",
        origins: ["https://acme.example"],
        thanksUrl: "https://acme.example/thanks",
        privacyUrl: "https://acme.example/privacy",
        notify: ["team@acme.example"],
        webhook: { url: "https://api.acme.example/api/webhooks/mail" },
        forms: { demo: FORM },
        inbound: {},
      });
      return {
        record: c.record,
        token: c.token,
        address: c.inboundAddress,
        form: c.formUrl("demo"),
      };
    });
    const record = parseRecord(
      JSON.parse(String(await resolve(outputs.record))),
    );
    const token = String(await resolve(outputs.token));
    assert.match(token, /^mk_/);
    assert.deepEqual(record.tokenSha256, [await sha256Hex(token)]);
    assert.ok(!JSON.stringify(record).includes(token));
    assert.equal(record.inboundAlias, "acme");
    // The widget's secret is sealed so only the service opens it.
    assert.equal(
      await open(
        svcSeal.privateKey,
        svcSeal.publicKey,
        record.sealed!.captchaSecret!,
      ),
      "0x-secret-mail-captcha",
    );
    assert.equal(await resolve(outputs.address), "acme@in.example.com");
    assert.equal(
      await resolve(outputs.form),
      "https://mail.example.com/v1/forms/acme.production/demo",
    );
    assertParts(run.byName("mail-record").inputs, {
      namespaceId: "registry-1",
      keyName: "client:acme.production",
    });
    assertParts(run.byName("mail-alias").inputs, {
      keyName: "alias:acme",
      value: "acme.production",
    });
    assertParts(run.byName("mail-inbound-rule").inputs, {
      zoneId: "zone-lab",
      matchers: [
        { type: "literal", field: "to", value: "acme@in.example.com" },
      ],
      actions: [{ type: "worker", values: ["lab-mail"] }],
    });
  });

  it("reads the service through declared edges only", () => {
    const edges = mailServiceEdges("lab", ["staging", "production"]);
    assert.equal(edges.length, MAIL_SERVICE_OUTPUTS.length * 2);
    const seen: string[] = [];
    const svc = mailServiceFrom(
      { output: (a, s, k) => (seen.push(`${a}/${s}#${k}`), `${k}-value`) },
      "lab",
      "production",
    );
    assert.equal(svc.mailUrl, "mailUrl-value");
    assert.deepEqual(
      seen,
      MAIL_SERVICE_OUTPUTS.map((k) => `lab/production#${k}`),
    );
  });

  describe("lists", () => {
    const client = (
      name: string,
      lists: Record<string, ListDefinition>,
      service: MailServiceRef = ref(),
    ) =>
      new orchestrator.MailClient(name, {
        accountId: "acct",
        app: "acme",
        stage: "production",
        service,
        displayName: "Acme",
        origins: ["https://acme.example"],
        thanksUrl: "https://acme.example/thanks",
        privacyUrl: "https://acme.example/privacy",
        notify: ["team@acme.example"],
        forms: { demo: FORM },
        lists,
        captcha: false,
      });

    it("writes the lists into the entry and gives the sign-up and backend URLs", async () => {
      const { outputs } = await runProgram(async () => {
        const c = client("mail", {
          blog: { enabled: true, from: "Acme Blog", subjectPrefix: "[Blog]" },
        });
        return {
          record: c.record,
          subscribe: c.listSubscribeUrl("blog"),
          list: c.listUrl("blog"),
        };
      });
      const record = parseRecord(
        JSON.parse(String(await resolve(outputs.record))),
      );
      assert.deepEqual(record.lists, {
        blog: { enabled: true, from: "Acme Blog", subjectPrefix: "[Blog]" },
      });
      assert.equal(
        await resolve(outputs.subscribe),
        "https://mail.example.com/v1/lists/acme.production/blog/subscribe",
      );
      assert.equal(
        await resolve(outputs.list),
        "https://mail.example.com/v1/lists/acme.production/blog",
      );
    });

    it("fails while the program is built on a list the service would refuse, naming it", () => {
      assert.throws(() => client("bad", { "Not A Name": { from: "Acme" } }), {
        message: /MailClient `bad`: lists.Not A Name: name must be/,
      });
      assert.throws(() => client("bad", { blog: { from: "" } }), {
        message: /lists.blog.from/,
      });
    });

    it("the service says whether lists can work: any address and open recipients", async () => {
      const read = async (args: Partial<MailServiceArgs>) => {
        const { outputs } = await runProgram(async () => {
          const s = new orchestrator.MailService("mail", {
            ...serviceArgs,
            ...args,
          });
          return { v: s.outputs.mailListsAvailable };
        });
        return resolve(outputs.v);
      };
      assert.equal(await read({}), "false");
      assert.equal(
        await read({
          outbound: { provider: "cloudflare", recipients: "any" },
          allowOpenRecipients: true,
        }),
        "true",
      );
      assert.equal(
        await read({
          outbound: { provider: "cloudflare", recipients: "any" },
        }),
        "false",
      );
      assert.equal(
        await read({
          outbound: {
            provider: "http",
            preset: "resend",
            token: "t",
          },
          allowOpenRecipients: true,
        }),
        "true",
      );
      assert.equal(
        await read({
          outbound: {
            provider: "aws-ses",
            region: "eu-west-1",
            accessKeyId: "a",
            secretAccessKey: "s",
          },
          allowOpenRecipients: true,
        }),
        "true",
      );
      assert.equal(
        await read({
          outbound: { provider: "log" },
          allowOpenRecipients: true,
        }),
        "true",
      );
    });

    it("a list is off unless it says enabled: true, and the entry then carries no flag", async () => {
      const info = mock.method(pulumi.log, "info", async () => {});
      try {
        const { outputs } = await runProgram(async () => {
          const c = client(
            "mail",
            { blog: { from: "Acme" }, news: { enabled: false, from: "Acme" } },
            ref({ mailListsAvailable: "true" }),
          );
          return { record: c.record };
        });
        const record = parseRecord(
          JSON.parse(String(await resolve(outputs.record))),
        );
        assert.deepEqual(record.lists, {
          blog: { from: "Acme" },
          news: { from: "Acme" },
        });
        const said = info.mock.calls.map((c) => String(c.arguments[0]));
        assert.equal(said.length, 2);
        assert.match(
          said[0]!,
          /list `blog` is not enabled \(`enabled` defaults to false\); sign-up, confirm and send answer LIST_NOT_ENABLED$/,
        );
      } finally {
        info.mock.restore();
      }
    });

    it("a disabled list says why it would not work yet: the provider and the sender", async () => {
      const info = mock.method(pulumi.log, "info", async () => {});
      try {
        await runProgram(async () => {
          const c = client(
            "mail",
            { blog: {} },
            ref({ mailListsAvailable: "false" }),
          );
          return { record: c.record };
        });
        const said = info.mock.calls
          .map((c) => String(c.arguments[0]))
          .join("\n");
        assert.match(said, /Still missing: /);
        assert.match(said, /`from` \(the sender's display name\) is missing/);
        assert.match(
          said,
          /provider cannot reach arbitrary addresses \(cloudflare with recipients "any", aws-ses or http\)/,
        );
      } finally {
        info.mock.restore();
      }
    });

    it("checkLists fails an enabled list the service cannot mail, naming the list and the reason", () => {
      const quiet = () => {};
      assert.throws(
        () =>
          checkLists(
            "mail",
            { blog: { enabled: true, from: "Acme" } },
            false,
            quiet,
          ),
        {
          message:
            /MailClient `mail`: list `blog` is enabled but cannot work: the mail service's provider cannot reach arbitrary addresses/,
        },
      );
      assert.throws(
        () => checkLists("mail", { blog: { enabled: true } }, true, quiet),
        { message: /list `blog` is enabled but cannot work: `from`/ },
      );
      // Enabled without a sender also fails at build time, before any service is read.
      assert.throws(() => client("bad", { blog: { enabled: true } }), {
        message:
          /MailClient `bad`: lists.blog.from: the sender's display name is required once the list is enabled/,
      });
    });

    it("checkLists lets an enabled list pass when the service reaches any address or its output is not read", () => {
      const said: string[] = [];
      const log = (m: string) => said.push(m);
      const list = { blog: { enabled: true, from: "Acme" } };
      checkLists("mail", list, true, log);
      checkLists("mail", list, undefined, log);
      assert.deepEqual(said, []);
    });

    it("checkLists says why a disabled list would not work yet, and never throws for it", () => {
      const said: string[] = [];
      const log = (m: string) => said.push(m);
      checkLists("mail", { blog: {}, news: { from: "Acme" } }, false, log);
      assert.equal(said.length, 2);
      assert.match(said[0]!, /`from` \(the sender's display name\) is missing/);
      assert.match(
        said[0]!,
        /provider cannot reach arbitrary addresses \(cloudflare with recipients "any", aws-ses or http\)/,
      );
      assert.doesNotMatch(said[1]!, /display name/);
      assert.match(said[1]!, /Still missing: the mail service's provider/);
      said.length = 0;
      checkLists("mail", { blog: { from: "Acme" } }, true, log);
      assert.deepEqual(said, [
        "MailClient `mail`: list `blog` is not enabled (`enabled` defaults to false); sign-up, confirm and send answer LIST_NOT_ENABLED",
      ]);
    });

    it("reads the lists output through its own declared edge, only when asked", () => {
      const without = mailServiceEdges("lab", ["production"]);
      const withLists = mailServiceEdges("lab", ["production"], {
        lists: true,
      });
      assert.equal(withLists.length, without.length + 1);
      assert.deepEqual(withLists.at(-1), {
        app: "lab",
        stage: "production",
        key: "mailListsAvailable",
      });
      const seen: string[] = [];
      const svc = mailServiceFrom(
        { output: (_a, _s, k) => (seen.push(k), `${k}-value`) },
        "lab",
        "production",
        { lists: true },
      );
      assert.equal(svc.mailListsAvailable, "mailListsAvailable-value");
      assert.ok(seen.includes("mailListsAvailable"));
    });
  });

  it("fails while the program is built on an entry the service would refuse", () => {
    assert.throws(
      () =>
        new orchestrator.MailClient("bad", {
          accountId: "acct",
          app: "acme",
          stage: "production",
          service: ref(),
          displayName: "Acme",
          origins: ["http://insecure.example"],
          thanksUrl: "https://acme.example/thanks",
          privacyUrl: "https://acme.example/privacy",
          notify: ["team@acme.example"],
          forms: { demo: FORM },
          captcha: false,
        }),
      { message: /MailClient `bad`: origins\[0\]: must be https/ },
    );
  });

  /**
   * SCALE: twenty-five clients (five apps, each with production, staging and
   * previews) register against ONE service in one program. Every client has its
   * own entry, id, alias, rule and token, and nothing is shared between them.
   */
  it("keeps 25 clients apart: distinct entries, tokens, aliases and rules", async () => {
    const apps = ["alpha", "bravo", "charlie", "delta", "echo"];
    const stages = ["production", "staging", "pr-1", "pr-2", "pr-3"];
    const { outputs, run } = await runProgram(async () => {
      const out: Record<string, unknown> = {};
      for (const app of apps)
        for (const stage of stages) {
          const c = new orchestrator.MailClient(`mail-${app}-${stage}`, {
            accountId: "acct",
            app,
            stage,
            service:
              stage.startsWith("pr-") || stage === "staging"
                ? ref({
                    mailRegistryId: "registry-staging",
                    mailInboundDomain: "in-staging.example.com",
                  })
                : ref(),
            displayName: app,
            origins: [`https://${app}.example`],
            thanksUrl: `https://${app}.example/thanks`,
            privacyUrl: `https://${app}.example/privacy`,
            notify: [`team@${app}.example`],
            forms: { demo: FORM },
            inbound: {},
            captcha: false,
          });
          out[`${app}.${stage}`] = c.token;
          // Settled too, so every registration has reached the monitor.
          out[`${app}.${stage}#record`] = c.record;
          out[`${app}.${stage}#address`] = c.inboundAddress;
        }
      return out;
    });
    const tokens = await Promise.all(
      Object.entries(outputs)
        .filter(([k]) => !k.includes("#"))
        .map(([, t]) => resolve(t)),
    );
    assert.equal(new Set(tokens).size, 25);
    const records = run.resources.filter((r) => r.name.endsWith("-record"));
    assert.equal(records.length, 25);
    assert.equal(new Set(records.map((r) => r.inputs.keyName)).size, 25);
    const aliases = run.resources
      .filter((r) => r.name.endsWith("-alias"))
      .map((r) => `${r.inputs.namespaceId}/${r.inputs.keyName}`);
    assert.equal(new Set(aliases).size, 25);
    const rules = run.resources
      .filter((r) => r.name.endsWith("-inbound-rule"))
      .map((r) => (r.inputs.matchers as { value: string }[])[0]!.value);
    assert.equal(new Set(rules).size, 25);
    assert.ok(rules.includes("alpha@in.example.com"));
    assert.ok(rules.includes("alpha@in-staging.example.com"));
    assert.ok(rules.includes("alpha-pr-1@in-staging.example.com"));
    // Production entries land in the production registry, everything else in staging's.
    for (const r of records)
      assert.equal(
        r.inputs.namespaceId,
        String(r.inputs.keyName).endsWith(".production")
          ? "registry-1"
          : "registry-staging",
      );
  });
});

describe("EmailRouting", () => {
  it("refuses a rule with no action or two, and an upper-case address", () => {
    assert.throws(
      () =>
        new orchestrator.EmailRouting("x", {
          zoneId: "z",
          rules: [{ address: "a@example.com" }],
        }),
      { message: /exactly one/ },
    );
    assert.throws(
      () =>
        new orchestrator.EmailRouting("y", {
          zoneId: "z",
          rules: [{ address: "A@example.com", worker: "w" }],
        }),
      { message: /lower-case/ },
    );
  });
});
