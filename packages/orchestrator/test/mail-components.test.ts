import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as pulumi from "@pulumi/pulumi";
import { orchestrator } from "../src/index.js";
import {
  FRAMEWORK_ROOT_ENV,
  MAIL_SERVICE_OUTPUTS,
  checkMailServiceArgs,
  mailServiceModule,
  type MailServiceArgs,
} from "../src/components/mail-service.js";
import {
  checkLists,
  mailServiceEdges,
  mailServiceFrom,
  type MailServiceRef,
} from "../src/components/mail-client.js";
import { parseRecord, type ListDefinition } from "../src/mail/contract.js";
import {
  open,
  sealingKeyFromSeed,
  seedFrom,
  sha256Hex,
} from "../src/mail/crypto.js";
import { installMocks, resolve, runProgram } from "./helpers/pulumi-mock.js";

// The service uploads the module the framework ships; a stand-in keeps this suite
// independent of the bundle's build (its own test pins that file).
const root = fs.mkdtempSync(path.join(os.tmpdir(), "mail-root-"));
fs.mkdirSync(path.join(root, "mail"));
fs.writeFileSync(
  path.join(root, "mail", "service.mjs"),
  "export default {};\n",
);
const previousRoot = process.env[FRAMEWORK_ROOT_ENV];

beforeAll(async () => {
  process.env[FRAMEWORK_ROOT_ENV] = root;
  await installMocks();
});
afterAll(() => {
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
    expect(types).toEqual(
      expect.arrayContaining([
        "cloudflare:index/workersKvNamespace:WorkersKvNamespace",
        "cloudflare:index/workersScript:WorkersScript",
        "cloudflare:index/workersCustomDomain:WorkersCustomDomain",
        "cloudflare:index/emailRoutingDns:EmailRoutingDns",
      ]),
    );
    // No per-client rule on the service: clients add their own.
    expect(types).not.toContain(
      "cloudflare:index/emailRoutingRule:EmailRoutingRule",
    );
    expect(run.byName("mail-registry").protect).toBe(true);
    expect(run.byName("mail-inbound-dns").inputs).toMatchObject({
      zoneId: "zone-lab",
      name: "in.example.com",
    });
    const script = run.resources.find(
      (r) => r.type === "cloudflare:index/workersScript:WorkersScript",
    )!;
    expect(script.name).toMatch(/-script-durable$/);
    const settled: Record<string, unknown> = {};
    for (const k of MAIL_SERVICE_OUTPUTS)
      settled[k] = await resolve(outputs[k]);
    expect(Object.keys(settled).sort()).toEqual(
      [...MAIL_SERVICE_OUTPUTS].sort(),
    );
    expect(settled.mailUrl).toBe("https://mail.example.com");
    expect(settled.mailInboundDomain).toBe("in.example.com");
    expect(String(settled.mailWebhookPublicKey)).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(String(settled.mailSealPublicKey)).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  it("refuses a configuration that cannot work, naming the field", () => {
    const bad = (o: Partial<MailServiceArgs>) => () =>
      checkMailServiceArgs({ ...serviceArgs, ...o });
    expect(bad({ from: "not-an-address" })).toThrow(/`from`/);
    expect(
      bad({
        outbound: {
          provider: "aws-ses",
          region: "europe",
          accessKeyId: "a",
          secretAccessKey: "b",
        },
      }),
    ).toThrow(/region/);
    expect(
      bad({ outbound: { provider: "http", preset: "generic", token: "t" } }),
    ).toThrow(/url/);
    expect(bad({ maxima: { sendsPerDay: 0 } })).toThrow(/maxima/);
  });

  it("finds the shipped module through the engine's variable", () => {
    expect(mailServiceModule({ [FRAMEWORK_ROOT_ENV]: "/fw" })).toBe(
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
    expect(token).toMatch(/^mk_/);
    expect(record.tokenSha256).toEqual([await sha256Hex(token)]);
    expect(JSON.stringify(record)).not.toContain(token);
    expect(record.inboundAlias).toBe("acme");
    // The widget's secret is sealed so only the service opens it.
    expect(
      await open(
        svcSeal.privateKey,
        svcSeal.publicKey,
        record.sealed!.captchaSecret!,
      ),
    ).toBe("0x-secret-mail-captcha");
    expect(await resolve(outputs.address)).toBe("acme@in.example.com");
    expect(await resolve(outputs.form)).toBe(
      "https://mail.example.com/v1/forms/acme.production/demo",
    );
    expect(run.byName("mail-record").inputs).toMatchObject({
      namespaceId: "registry-1",
      keyName: "client:acme.production",
    });
    expect(run.byName("mail-alias").inputs).toMatchObject({
      keyName: "alias:acme",
      value: "acme.production",
    });
    expect(run.byName("mail-inbound-rule").inputs).toMatchObject({
      zoneId: "zone-lab",
      matchers: [
        { type: "literal", field: "to", value: "acme@in.example.com" },
      ],
      actions: [{ type: "worker", values: ["lab-mail"] }],
    });
  });

  it("reads the service through declared edges only", () => {
    const edges = mailServiceEdges("lab", ["staging", "production"]);
    expect(edges).toHaveLength(MAIL_SERVICE_OUTPUTS.length * 2);
    const seen: string[] = [];
    const svc = mailServiceFrom(
      { output: (a, s, k) => (seen.push(`${a}/${s}#${k}`), `${k}-value`) },
      "lab",
      "production",
    );
    expect(svc.mailUrl).toBe("mailUrl-value");
    expect(seen).toEqual(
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
      expect(record.lists).toEqual({
        blog: { enabled: true, from: "Acme Blog", subjectPrefix: "[Blog]" },
      });
      expect(await resolve(outputs.subscribe)).toBe(
        "https://mail.example.com/v1/lists/acme.production/blog/subscribe",
      );
      expect(await resolve(outputs.list)).toBe(
        "https://mail.example.com/v1/lists/acme.production/blog",
      );
    });

    it("fails while the program is built on a list the service would refuse, naming it", () => {
      expect(() => client("bad", { "Not A Name": { from: "Acme" } })).toThrow(
        /MailClient `bad`: lists.Not A Name: name must be/,
      );
      expect(() => client("bad", { blog: { from: "" } })).toThrow(
        /lists.blog.from/,
      );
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
      expect(await read({})).toBe("false");
      expect(
        await read({
          outbound: { provider: "cloudflare", recipients: "any" },
          allowOpenRecipients: true,
        }),
      ).toBe("true");
      expect(
        await read({
          outbound: { provider: "cloudflare", recipients: "any" },
        }),
      ).toBe("false");
      expect(
        await read({
          outbound: {
            provider: "http",
            preset: "resend",
            token: "t",
          },
          allowOpenRecipients: true,
        }),
      ).toBe("true");
      expect(
        await read({
          outbound: {
            provider: "aws-ses",
            region: "eu-west-1",
            accessKeyId: "a",
            secretAccessKey: "s",
          },
          allowOpenRecipients: true,
        }),
      ).toBe("true");
      expect(
        await read({
          outbound: { provider: "log" },
          allowOpenRecipients: true,
        }),
      ).toBe("true");
    });

    it("a list is off unless it says enabled: true, and the entry then carries no flag", async () => {
      const info = jest
        .spyOn(pulumi.log, "info")
        .mockImplementation(async () => {});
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
        expect(record.lists).toEqual({
          blog: { from: "Acme" },
          news: { from: "Acme" },
        });
        const said = info.mock.calls.map((c) => String(c[0]));
        expect(said).toHaveLength(2);
        expect(said[0]).toMatch(
          /list `blog` is not enabled \(`enabled` defaults to false\); sign-up, confirm and send answer LIST_NOT_ENABLED$/,
        );
      } finally {
        info.mockRestore();
      }
    });

    it("a disabled list says why it would not work yet: the provider and the sender", async () => {
      const info = jest
        .spyOn(pulumi.log, "info")
        .mockImplementation(async () => {});
      try {
        await runProgram(async () => {
          const c = client(
            "mail",
            { blog: {} },
            ref({ mailListsAvailable: "false" }),
          );
          return { record: c.record };
        });
        const said = info.mock.calls.map((c) => String(c[0])).join("\n");
        expect(said).toMatch(/Still missing: /);
        expect(said).toMatch(/`from` \(the sender's display name\) is missing/);
        expect(said).toMatch(
          /provider cannot reach arbitrary addresses \(cloudflare with recipients "any", aws-ses or http\)/,
        );
      } finally {
        info.mockRestore();
      }
    });

    it("checkLists fails an enabled list the service cannot mail, naming the list and the reason", () => {
      const quiet = () => {};
      expect(() =>
        checkLists(
          "mail",
          { blog: { enabled: true, from: "Acme" } },
          false,
          quiet,
        ),
      ).toThrow(
        /MailClient `mail`: list `blog` is enabled but cannot work: the mail service's provider cannot reach arbitrary addresses/,
      );
      expect(() =>
        checkLists("mail", { blog: { enabled: true } }, true, quiet),
      ).toThrow(/list `blog` is enabled but cannot work: `from`/);
      // Enabled without a sender also fails at build time, before any service is read.
      expect(() => client("bad", { blog: { enabled: true } })).toThrow(
        /MailClient `bad`: lists.blog.from: the sender's display name is required once the list is enabled/,
      );
    });

    it("checkLists lets an enabled list pass when the service reaches any address or its output is not read", () => {
      const said: string[] = [];
      const log = (m: string) => said.push(m);
      const list = { blog: { enabled: true, from: "Acme" } };
      checkLists("mail", list, true, log);
      checkLists("mail", list, undefined, log);
      expect(said).toEqual([]);
    });

    it("checkLists says why a disabled list would not work yet, and never throws for it", () => {
      const said: string[] = [];
      const log = (m: string) => said.push(m);
      checkLists("mail", { blog: {}, news: { from: "Acme" } }, false, log);
      expect(said).toHaveLength(2);
      expect(said[0]).toMatch(
        /`from` \(the sender's display name\) is missing/,
      );
      expect(said[0]).toMatch(
        /provider cannot reach arbitrary addresses \(cloudflare with recipients "any", aws-ses or http\)/,
      );
      expect(said[1]).not.toMatch(/display name/);
      expect(said[1]).toMatch(/Still missing: the mail service's provider/);
      said.length = 0;
      checkLists("mail", { blog: { from: "Acme" } }, true, log);
      expect(said).toEqual([
        "MailClient `mail`: list `blog` is not enabled (`enabled` defaults to false); sign-up, confirm and send answer LIST_NOT_ENABLED",
      ]);
    });

    it("reads the lists output through its own declared edge, only when asked", () => {
      const without = mailServiceEdges("lab", ["production"]);
      const withLists = mailServiceEdges("lab", ["production"], {
        lists: true,
      });
      expect(withLists).toHaveLength(without.length + 1);
      expect(withLists.at(-1)).toEqual({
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
      expect(svc.mailListsAvailable).toBe("mailListsAvailable-value");
      expect(seen).toContain("mailListsAvailable");
    });
  });

  it("fails while the program is built on an entry the service would refuse", () => {
    expect(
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
    ).toThrow(/MailClient `bad`: origins\[0\]: must be https/);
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
    expect(new Set(tokens).size).toBe(25);
    const records = run.resources.filter((r) => r.name.endsWith("-record"));
    expect(records).toHaveLength(25);
    expect(new Set(records.map((r) => r.inputs.keyName)).size).toBe(25);
    const aliases = run.resources
      .filter((r) => r.name.endsWith("-alias"))
      .map((r) => `${r.inputs.namespaceId}/${r.inputs.keyName}`);
    expect(new Set(aliases).size).toBe(25);
    const rules = run.resources
      .filter((r) => r.name.endsWith("-inbound-rule"))
      .map((r) => (r.inputs.matchers as { value: string }[])[0]!.value);
    expect(new Set(rules).size).toBe(25);
    expect(rules).toContain("alpha@in.example.com");
    expect(rules).toContain("alpha@in-staging.example.com");
    expect(rules).toContain("alpha-pr-1@in-staging.example.com");
    // Production entries land in the production registry, everything else in staging's.
    for (const r of records)
      expect(r.inputs.namespaceId).toBe(
        String(r.inputs.keyName).endsWith(".production")
          ? "registry-1"
          : "registry-staging",
      );
  });
});

describe("EmailRouting", () => {
  it("refuses a rule with no action or two, and an upper-case address", () => {
    expect(
      () =>
        new orchestrator.EmailRouting("x", {
          zoneId: "z",
          rules: [{ address: "a@example.com" }],
        }),
    ).toThrow(/exactly one/);
    expect(
      () =>
        new orchestrator.EmailRouting("y", {
          zoneId: "z",
          rules: [{ address: "A@example.com", worker: "w" }],
        }),
    ).toThrow(/lower-case/);
  });
});
