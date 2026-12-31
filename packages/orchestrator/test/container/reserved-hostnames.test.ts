import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  planContainer,
  planPod,
  ReservedHostnameError,
} from "../../src/plan/plan.ts";
import { fleetCrossCheck } from "../../src/validate/validate.ts";
import {
  publishContainerDns,
  removeContainerDns,
} from "../../src/container/dns.ts";
import type { HostSpec } from "../../src/schema/host.ts";
import type { FleetRead } from "../../src/fleet/read.ts";
import { fakeFetch } from "../helpers/fake-fetch.ts";
import { memberFile, podRead } from "../helpers/pod-read.ts";
import { CONTAINER_SECRETS, loadInput } from "./helpers.ts";

/**
 * The host's own hostnames (the gateway's) are RESERVED. A manifest that
 * rendered `api.<zone>` as a container route would win routing (the
 * container's router outranks the gateway's catch-all), and because the
 * gateway's CNAME carries the same ownership tag as container records, that
 * container's teardown would delete the gateway's record. Three layers refuse it: the schema (`{user}` in both templates),
 * `planContainer` (every verb), and the DNS publisher/remover.
 */
function withGateway(spec: HostSpec, host: string): HostSpec {
  return {
    ...spec,
    gateway: {
      host,
      imageTag: "1",
      appFrom: {
        appId: "secret:gatewayAppId",
        privateKey: "secret:gatewayAppPrivateKey",
      },
      brokerSecretFrom: "secret:gatewayBridgeSecret",
      githubClientIdFrom: "secret:gatewayGithubClientId",
    } as HostSpec["gateway"],
  };
}

describe("reserved hostnames (R1)", () => {
  it("planContainer refuses a container whose rendered hostname is the gateway's — any verb, any case", async () => {
    const input = await loadInput("engineer", "alice");
    const spec = withGateway(input.spec, "DEV-ALICE.acme.example");
    assert.throws(
      () => planContainer(input.manifest, spec, "alice", input.zone),
      ReservedHostnameError,
    );
    assert.throws(
      () => planContainer(input.manifest, spec, "alice", input.zone),
      {
        message:
          /hostname `dev-alice\.acme\.example` is reserved by host `acme-hel1` \(its gateway\)/,
      },
    );
    // A port hostname collides too.
    const port = withGateway(input.spec, "marketplace-dev-alice.acme.example");
    assert.throws(
      () => planContainer(input.manifest, port, "alice", input.zone),
      ReservedHostnameError,
    );
    // Another user is unaffected.
    assert.doesNotThrow(() =>
      planContainer(input.manifest, spec, "bob", input.zone),
    );
  });

  it("the DNS publisher and remover refuse a reserved name BEFORE any API call", async () => {
    const input = await loadInput("engineer", "alice");
    const plan = planContainer(input.manifest, input.spec, "alice", input.zone);
    const spec = withGateway(input.spec, "dev-alice.acme.example");
    const { fetch, calls } = fakeFetch([]);
    const c = {
      spec,
      plan,
      tunnelId: "tid-1",
      secrets: CONTAINER_SECRETS,
      fetch,
      log: () => {},
    };
    await assert.rejects(publishContainerDns(c), ReservedHostnameError);
    await assert.rejects(removeContainerDns(c), ReservedHostnameError);
    assert.deepEqual(calls, []);
  });

  it("a POD-LESS fleet WARNS on two entries that render the same name for one user (one domain per developer; provision enforces it) and attributes per-repo errors", async () => {
    const input = await loadInput("engineer", "alice");
    const entry = (slug: string, manifest = input.manifest) => ({
      kind: "container" as const,
      url: `https://github.com/${slug}`,
      slug,
      ref: "main",
      sha: "a".repeat(40),
      devcontainerPath: ".devcontainer/devcontainer.json",
      devcontainerText: "{}",
      devcontainer: { status: "resolved" as const, manifest, warnings: [] },
    });
    const read: FleetRead = {
      fleet: {} as FleetRead["fleet"],
      host: { spec: input.spec, source: "test" } as FleetRead["host"],
      repos: [entry("acme/app"), entry("acme/other")],
      skipped: [],
    };
    const warnings: string[] = [];
    const errors = fleetCrossCheck(read, warnings);
    assert.deepEqual(errors, []);
    assert.deepEqual(
      warnings.filter((w) => w.includes("one domain per developer")),
      [
        "acme/other: hostnames.default `dev-{user}.{zone}` is also acme/app's — one developer holds ONE of these two on host `acme-hel1` (one domain per developer); provisioning the second refuses until the first is torn down",
      ],
    );
    // Distinct templates pass; a per-repo crossCheck error is attributed.
    const other = structuredClone(input.manifest);
    other.hostnames.default = "{user}-{repo}.{zone}";
    other.hostnames.port = "{port}-{user}-{repo}.{zone}";
    other.access.tailscale = { hostname: "{user}-{repo}" };
    other.hostnames.zone = "nowhere.example";
    const errors2 = fleetCrossCheck(
      { ...read, repos: [entry("acme/app"), entry("acme/other", other)] },
      warnings,
    );
    assert.deepEqual(errors2, [
      "acme/other: hostnames.zone: `nowhere.example` is not one of host `acme-hel1`'s dns.zones [acme.example]",
    ]);
  });
});

/**
 * The POD fleet: two entries on the pod's apex are the
 * point, not a warning; what IS refused is anything two members would both
 * bind or both be named in the ONE network namespace — each refusal below
 * beside its positive control — and R1 runs over the UNION of the members'
 * names, since that is what the DNS publisher writes.
 */
describe("the pod fleet", () => {
  const check = (read: FleetRead) => {
    const warnings: string[] = [];
    const errors = fleetCrossCheck(read, warnings);
    return { errors, warnings };
  };
  const web = (
    extra: Record<string, unknown> = {},
    cn: Record<string, unknown> = {},
  ) => memberFile(3000, "web", extra, cn);
  const api = (
    extra: Record<string, unknown> = {},
    cn: Record<string, unknown> = {},
  ) => memberFile(4000, "api", extra, cn);

  it("two entries on the pod apex: no errors, no `one domain per developer` warning", () => {
    const r = check(
      podRead([
        { slug: "acme/web", text: web() },
        { slug: "acme/api", text: api() },
        { slug: "acme/docs" },
      ]),
    );
    assert.deepEqual(r.errors, []);
    assert.deepEqual(
      r.warnings.filter((w) => w.includes("one domain")),
      [],
    );
    // Only what each image earns alone.
    assert.equal(r.warnings.length, 2);
    assert.ok(
      r.warnings[0]!.includes(
        "acme/web: image.ref `ghcr.io/acme/web:factory` has no pull token",
      ),
      r.warnings[0]!,
    );
    assert.ok(
      r.warnings[1]!.includes(
        "acme/api: image.ref `ghcr.io/acme/api:factory` has no pull token",
      ),
      r.warnings[1]!,
    );
  });

  it("refuses `services.postgres` in two members, `services.redis` in two, and `services.s3` in two; one each passes", () => {
    const pg = {
      services: {
        postgres: { databases: ["x"], exports: { DATABASE_URL: "x" } },
      },
    };
    const rd = { services: { redis: { exports: { url: "REDIS_URL" } } } };
    const s3 = { services: { s3: { exports: { endpoint: "S3_ENDPOINT" } } } };
    const all = {
      services: { ...pg.services, ...rd.services, ...s3.services },
    };
    const both = check(
      podRead([
        { slug: "acme/web", text: web({}, all) },
        { slug: "acme/api", text: api({}, all) },
      ]),
    );
    assert.deepEqual(both.errors, [
      "`services.postgres` is on in 2 members [acme/web, acme/api] on port 5432 — the pod is one network namespace, so each member's Postgres needs its own port: set `services.postgres.port` in all but one (the default is 5432)",
      "`services.redis` is on in 2 members [acme/web, acme/api] — the pod is one network namespace and the sidecars bind 6379/8079, so ONE member per pod may run it",
      "`services.s3` is on in 2 members [acme/web, acme/api] — the pod is one network namespace and the object store binds 9000, so ONE member per pod may run it",
    ]);
    const one = check(
      podRead([
        {
          slug: "acme/web",
          text: web({}, { services: { ...pg.services, ...s3.services } }),
        },
        { slug: "acme/api", text: api({}, rd) },
      ]),
    );
    assert.deepEqual(one.errors, []);
  });

  it("two members may each run Postgres when each has its own port; a port another service holds is refused", () => {
    const pgAt = (port?: number) => ({
      services: {
        postgres: {
          databases: ["x"],
          exports: { DATABASE_URL: "x" },
          ...(port ? { port } : {}),
        },
      },
    });
    const ok = check(
      podRead([
        { slug: "acme/web", text: web({}, pgAt()) },
        { slug: "acme/api", text: api({}, pgAt(5433)) },
      ]),
    );
    assert.deepEqual(ok.errors, []);
    // the same non-default port twice
    const twice = check(
      podRead([
        { slug: "acme/web", text: web({}, pgAt(5433)) },
        { slug: "acme/api", text: api({}, pgAt(5433)) },
      ]),
    );
    assert.equal(twice.errors.length, 1);
    assert.ok(twice.errors[0]!.includes("on port 5433"), twice.errors[0]!);
    // a port the pod's own services bind
    const fixed = check(
      podRead([
        { slug: "acme/web", text: web({}, pgAt()) },
        { slug: "acme/api", text: api({}, pgAt(6379)) },
      ]),
    );
    assert.equal(fixed.errors.length, 1);
    assert.ok(
      fixed.errors[0]!.includes("is the container-local Redis"),
      fixed.errors[0]!,
    );
  });

  it("with siblings on, every member must declare ONE `repo.user` (a shared tree needs one uid); with siblings off two users pass", () => {
    // The devcontainer reader already refuses a `remoteUser` other than
    // `developer`, so a real read never differs; the rule is the pod's own
    // guard for the day that relaxes — exercised on a mutated read.
    const twoUsers = (siblings: boolean) => {
      const read = podRead(
        [
          { slug: "acme/web", text: web() },
          { slug: "acme/api", text: api() },
        ],
        { pod: { siblings } },
      );
      const api2 = read.repos.find((r) => r.slug === "acme/api")!;
      if (api2.kind !== "container" || api2.devcontainer.status !== "resolved")
        throw new Error("fixture");
      api2.devcontainer.manifest.repo.user = "svc";
      return check(read).errors;
    };
    assert.deepEqual(twoUsers(true), [
      "`pod.siblings` mounts every member's checkout in every member, which needs ONE user across the pod — the members declare `developer` (acme/web) and `svc` (acme/api); align `remoteUser`, or set `pod.siblings: false`",
    ]);
    assert.deepEqual(twoUsers(false), []);
  });

  it("refuses a public port NAME declared by two members — its hostname routes for every member at once; private or default ports may share a label", () => {
    const withDocs = (port: number, extra: Record<string, unknown> = {}) =>
      memberFile(
        3000 + port,
        "web",
        {
          forwardPorts: [3000 + port, port],
          portsAttributes: {
            [String(3000 + port)]: { label: "web" },
            [String(port)]: { label: "docs" },
          },
        },
        {
          ports: {
            web: { public: true, auth: "none", default: true },
            docs: { public: true, auth: "none", ...extra },
          },
        },
      );
    const r = check(
      podRead([
        { slug: "acme/web", text: withDocs(4400) },
        { slug: "acme/api", text: withDocs(4500) },
      ]),
    );
    assert.deepEqual(r.errors, [
      "acme/api: public port name `docs` is also acme/web's — every member's port hostnames route at once (`docs-…` would be two members' name), so a public port name belongs to ONE member of a pod; relabel one",
    ]);
    // A private port by the same label is nobody's hostname.
    const priv = memberFile(
      3500,
      "web",
      {
        forwardPorts: [3500, 4500],
        portsAttributes: {
          "3500": { label: "web" },
          "4500": { label: "docs" },
        },
      },
      { ports: { web: { public: true, auth: "none", default: true } } },
    );
    assert.deepEqual(
      check(
        podRead([
          { slug: "acme/web", text: withDocs(4400) },
          { slug: "acme/api", text: priv },
        ]),
      ).errors,
      [],
    );
  });

  it("refuses a port NUMBER declared by two members — public, path-routed or private alike; disjoint ports pass", () => {
    const priv = (port: number, label: string) =>
      memberFile(
        port,
        label,
        {
          forwardPorts: [port, 9229],
          portsAttributes: {
            [String(port)]: { label },
            "9229": { label: "debug" },
          },
        },
        {
          ports: {
            [label]: { public: true, auth: "none", default: true },
            debug: { public: false },
          },
        },
      );
    const r = check(
      podRead([
        { slug: "acme/web", text: priv(3000, "web") },
        { slug: "acme/api", text: priv(4000, "api") },
      ]),
    );
    assert.deepEqual(r.errors, [
      "acme/api: port 9229 (`debug`) is also declared by acme/web — the members of a pod share one network namespace, so every declared port number must be unique across the fleet (public, path-routed and private alike)",
    ]);
    const same = check(
      podRead([
        { slug: "acme/web", text: web() },
        { slug: "acme/api", text: memberFile(3000, "api") },
      ]),
    );
    assert.equal(same.errors.length, 1);
    assert.ok(
      same.errors[0]!.includes(
        "acme/api: port 3000 (`api`) is also declared by acme/web",
      ),
      same.errors[0]!,
    );
    assert.deepEqual(
      check(
        podRead([
          { slug: "acme/web", text: web() },
          { slug: "acme/api", text: api() },
        ]),
      ).errors,
      [],
    );
  });

  it("refuses a declared port equal to a member's ssh port, and an ssh port on 22 / 5432 / 6379 / 8079 / 9000", () => {
    const r = check(
      podRead([
        { slug: "acme/web", text: web() },
        { slug: "acme/api", text: memberFile(2201, "api") },
      ]),
    );
    assert.deepEqual(r.errors, [
      "acme/api: port 2201 is acme/web's ssh port in the pod — declare another port or pin `pod.sshPort` elsewhere",
    ]);
    for (const [port, what] of [
      [5432, "the image's Postgres"],
      [6379, "the container-local Redis"],
      [8079, "the Redis REST proxy"],
      [9000, "the container-local object store"],
      [22, "the pod's front door (ssh)"],
    ] as const) {
      const bad = check(
        podRead([{ slug: "acme/web", text: web(), sshPort: port }]),
      );
      assert.deepEqual(bad.errors, [
        `acme/web: \`pod.sshPort: ${port}\` is ${what} — pick another port (the positional default is 2200 + the entry's position)`,
      ]);
    }
    assert.deepEqual(
      check(podRead([{ slug: "acme/web", text: web(), sshPort: 2300 }])).errors,
      [],
    );
    // 9001 is NOT reserved: it was MinIO's console listener, and
    // the gateway that replaced the store binds one port. A reservation with
    // nothing behind it is a refusal a developer cannot act on.
    assert.deepEqual(
      check(podRead([{ slug: "acme/web", text: web(), sshPort: 9001 }])).errors,
      [],
    );
    // An APP port on a fixed port is refused too — except the port that
    // publishes the member's own object store.
    const onStore = (extra: Record<string, unknown>) =>
      memberFile(
        3000,
        "web",
        {
          forwardPorts: [3000, 9000],
          portsAttributes: {
            "3000": { label: "web" },
            "9000": { label: "s3" },
          },
        },
        {
          ports: {
            web: { public: true, auth: "none", default: true },
            s3: { public: true, auth: "none" },
          },
          ...extra,
        },
      );
    assert.deepEqual(
      check(podRead([{ slug: "acme/web", text: onStore({}) }])).errors,
      [
        "acme/web: port 9000 (`s3`) is the container-local object store — the members of a pod share one network namespace; declare another port",
      ],
    );
    assert.deepEqual(
      check(
        podRead([
          {
            slug: "acme/web",
            text: onStore({
              services: {
                s3: { public: "s3", exports: { endpoint: "S3_URL" } },
              },
            }),
          },
        ]),
      ).errors,
      [],
    );
    // Two members on one ssh port (a hand-built read; the schema refuses it too).
    const dup = check(
      podRead([
        { slug: "acme/web", text: web(), sshPort: 2300 },
        { slug: "acme/api", text: api(), sshPort: 2300 },
      ]),
    );
    assert.deepEqual(dup.errors, [
      "acme/api: ssh port 2300 is also acme/web's — every member of a pod has its own sshd port",
    ]);
  });

  it("refuses a reserved, all-digit or duplicated name (workspace names included) and a service named like a public port", () => {
    const named = (name: string, port: number, label: string) =>
      memberFile(port, label, {}, { repo: { name } });
    const reserved = check(podRead([{ slug: "acme/net", text: web() }]));
    assert.deepEqual(reserved.errors, [
      "acme/net: service `net` is reserved in a pod (`net`, `redis`, `redis-rest`, `s3`, `s3-init`, `routes`, `egress` are the pod's own services) — set `customizations.orchestrator.repo.name` to another name",
    ]);
    assert.ok(
      check(
        podRead([{ slug: "acme/redis-rest", text: web() }]),
      ).errors[0]?.includes("service `redis-rest` is reserved in a pod"),
    );
    assert.ok(
      check(
        podRead([{ slug: "acme/s3-init", text: web() }]),
      ).errors[0]?.includes("service `s3-init` is reserved in a pod"),
    );
    // `routes` is the pod's pre-rendered routes DIRECTORY (`<dir>/routes/`
    // beside `<dir>/<svc>/`): a member by that name would share it.
    assert.ok(
      check(
        podRead([{ slug: "acme/routes", text: web() }]),
      ).errors[0]?.includes("service `routes` is reserved in a pod"),
    );
    // The shared root's own files: a WORKSPACE named like one
    // (a repository called `AGENTS.md` or `.claude` is a legal name at the
    // forge; the clone dir is the name lower-cased) would be mounted over
    // it — refused by name. A member's `repo.name` is a slug and cannot
    // spell these at all.
    assert.ok(
      check(
        podRead([
          { slug: "acme/web", text: web() },
          { slug: "acme/AGENTS.md" },
        ]),
      ).errors[0]?.includes(
        "workspace `agents.md` is a file of the pod's shared root",
      ),
    );
    assert.ok(
      check(
        podRead([{ slug: "acme/web", text: web() }, { slug: "acme/.claude" }]),
      ).errors[0]?.includes(
        "workspace `.claude` is a file of the pod's shared root",
      ),
    );
    assert.ok(
      check(
        podRead([{ slug: "acme/routes" }, { slug: "acme/web", text: web() }]),
      ).errors[0]?.includes("workspace `routes` is reserved in a pod"),
    );
    const digits = check(podRead([{ slug: "acme/2024", text: web() }]));
    assert.deepEqual(digits.errors, [
      "acme/2024: service `2024` is all digits — compose would read it as a number; set `customizations.orchestrator.repo.name`",
    ]);
    const dup = check(
      podRead([
        { slug: "acme/web", text: web() },
        { slug: "other/web", text: api() },
      ]),
    );
    assert.deepEqual(dup.errors, [
      "other/web: service `web` is also acme/web's — every member and workspace of a pod has its own name (`customizations.orchestrator.repo.name` on a member)",
    ]);
    const ws = check(
      podRead([
        { slug: "acme/web", text: web() },
        { slug: "docs/Web" }, // a workspace: its name is the url's last segment, lower-cased
      ]),
    );
    assert.deepEqual(ws.errors, [
      "docs/Web: workspace `web` is also acme/web's — every member and workspace of a pod has its own name (`customizations.orchestrator.repo.name` on a member)",
    ]);
    // A service named like another member's PUBLIC port.
    const clash = check(
      podRead([
        {
          slug: "acme/web",
          text: memberFile(
            3000,
            "web",
            {
              forwardPorts: [3000, 3001],
              portsAttributes: {
                "3000": { label: "web" },
                "3001": { label: "marketplace" },
              },
            },
            {
              ports: {
                web: { public: true, auth: "none", default: true },
                marketplace: { public: true, auth: "none" },
              },
            },
          ),
        },
        { slug: "acme/marketplace", text: api() },
      ]),
    );
    assert.deepEqual(clash.errors, [
      "acme/marketplace: the name `marketplace` is also a public port's name (acme/web's) — a member's service name and a public port's name share one label space in the pod's routes; rename one (`customizations.orchestrator.repo.name`, or the port's label)",
    ]);
    // Positive controls: a renamed member, a private port of the same name.
    assert.deepEqual(
      check(
        podRead([{ slug: "acme/net", text: named("network", 3000, "web") }]),
      ).errors,
      [],
    );
    assert.deepEqual(
      check(
        podRead([
          {
            slug: "acme/web",
            text: memberFile(
              3000,
              "web",
              {
                forwardPorts: [3000, 3001],
                portsAttributes: {
                  "3000": { label: "web" },
                  "3001": { label: "api" },
                },
              },
              {
                ports: {
                  web: { public: true, auth: "none", default: true },
                  api: { public: false },
                },
              },
            ),
          },
          { slug: "acme/api", text: api() },
        ]),
      ).errors,
      [],
    );
  });

  it("refuses a member whose file DECLARES hostnames different from the pod's; an absent block (the reader's default) and an equal one pass", () => {
    const declared = check(
      podRead([
        {
          slug: "acme/web",
          text: web(
            {},
            {
              hostnames: {
                default: "{user}-{repo}.{zone}",
                port: "{port}-{user}-{repo}.{zone}",
              },
            },
          ),
        },
      ]),
    );
    assert.deepEqual(declared.errors, [
      "acme/web: its dev-container file declares `hostnames.default: {user}-{repo}.{zone}` (the pod's: `dev-{user}.{zone}`), `hostnames.port: {port}-{user}-{repo}.{zone}` (the pod's: `{port}-dev-{user}.{zone}`) — in a pod the fleet's `pod.hostnames` name every member (the selected repo answers at the apex); remove the block from `customizations.orchestrator` or match the pod's",
    ]);
    const zone = check(
      podRead([
        {
          slug: "acme/web",
          text: web({}, { hostnames: { zone: "acme.example" } }),
        },
      ]),
    );
    assert.deepEqual(zone.errors, []);
    const otherZone = check(
      podRead([
        {
          slug: "acme/web",
          text: web({}, { hostnames: { zone: "nowhere.example" } }),
        },
      ]),
    );
    assert.equal(otherZone.errors.length, 2);
    assert.ok(
      otherZone.errors[0]!.includes(
        "acme/web: hostnames.zone: `nowhere.example` is not one of host",
      ),
      otherZone.errors[0]!,
    );
    assert.ok(
      otherZone.errors[1]!.includes(
        "acme/web: its dev-container file declares `hostnames.zone: nowhere.example` (the pod's: `acme.example`)",
      ),
      otherZone.errors[1]!,
    );
    // Absent: the reader fills `{user}-{repo}` and the pod's templates win — no error.
    assert.deepEqual(
      check(podRead([{ slug: "acme/web", text: web() }])).errors,
      [],
    );
    // Declared and equal to the pod's: fine (the dogfood files do this).
    assert.deepEqual(
      check(
        podRead([
          {
            slug: "acme/web",
            text: web(
              {},
              {
                hostnames: {
                  default: "dev-{user}.{zone}",
                  port: "{port}-dev-{user}.{zone}",
                },
              },
            ),
          },
        ]),
      ).errors,
      [],
    );
    // Declared and equal to CUSTOM pod templates: fine too.
    assert.deepEqual(
      check(
        podRead(
          [
            {
              slug: "acme/web",
              text: web({}, { hostnames: { default: "{user}-pod.{zone}" } }),
            },
          ],
          {
            pod: {
              hostnames: {
                default: "{user}-pod.{zone}",
                port: "{user}-pod-{port}.{zone}",
              },
            },
          },
        ),
      ).errors,
      [],
    );
  });

  it("`pod.default` naming a workspace is refused (the schema refuses it first; the pure check does too)", () => {
    const r = check(
      podRead([{ slug: "acme/web", text: web() }, { slug: "acme/docs" }], {
        pod: { default: "acme/docs" },
      }),
    );
    assert.deepEqual(r.errors, [
      "`pod.default` names `acme/docs`, a workspace entry — a workspace has no container to show; name a container entry",
    ]);
    assert.deepEqual(
      check(
        podRead([{ slug: "acme/web", text: web() }, { slug: "acme/docs" }], {
          pod: { default: "acme/web" },
        }),
      ).errors,
      [],
    );
  });

  it("WARNS on `features.innerDocker` (no inner Docker in a pod) and on the summed hostRequirements over the host; per-member requirements still refuse alone", () => {
    const dind = {
      features: { "ghcr.io/devcontainers/features/docker-in-docker:2": {} },
    };
    const r = check(
      podRead([
        {
          slug: "acme/web",
          text: web({ ...dind, hostRequirements: { cpus: 2, memory: "3gb" } }),
        },
        {
          slug: "acme/api",
          text: api({ hostRequirements: { cpus: 1, memory: "2gb" } }),
        },
      ]),
    );
    assert.deepEqual(r.errors, []);
    assert.equal(r.warnings.length, 4);
    assert.ok(r.warnings[0]!.includes("acme/web: image.ref"), r.warnings[0]!);
    assert.equal(
      r.warnings[1]!,
      "acme/web: `features.innerDocker` is unavailable in a pod (one shared network namespace, no nested runtime) — the member runs without inner Docker",
    );
    assert.ok(r.warnings[2]!.includes("acme/api: image.ref"), r.warnings[2]!);
    assert.equal(
      r.warnings[3]!,
      "the pod's members [acme/web, acme/api] together ask for 3 vCPU (host: 2), 5gb memory (host: 4gb) — more than host `acme-hel1`'s `cpx22`; every member runs at once, so a developer's pod may not fit: pick a bigger server type or lower a member's `hostRequirements`",
    );
    // Each member alone is still checked: one that exceeds the host by itself is an ERROR.
    const alone = check(
      podRead([
        { slug: "acme/web", text: web({ hostRequirements: { cpus: 64 } }) },
      ]),
    );
    assert.deepEqual(alone.errors, [
      "acme/web: `hostRequirements.cpus: 64` exceeds host `acme-hel1`'s `cpx22` (2 vCPU) — pick a host that fits, or lower the requirement",
    ]);
    // Fits: no warning at all beyond the images'.
    const fits = check(
      podRead([
        {
          slug: "acme/web",
          text: web({ hostRequirements: { cpus: 1, memory: "1gb" } }),
        },
        {
          slug: "acme/api",
          text: api({ hostRequirements: { cpus: 1, memory: "1gb" } }),
        },
      ]),
    );
    assert.deepEqual(
      fits.warnings.filter((w) => !w.includes("pull token")),
      [],
    );
  });

  it("an unreadable member is the fleet's error by repo; the other members are still checked", () => {
    const read = podRead([
      { slug: "acme/web", text: web() },
      { slug: "acme/api", text: api() },
    ]);
    read.repos[0]!.devcontainer = {
      status: "invalid",
      errors: [
        "fleet repo `acme/web`: no `.devcontainer/devcontainer.json` at ref `main`",
      ],
      warnings: [],
    };
    const r = check(read);
    assert.deepEqual(r.errors, [
      "fleet repo `acme/web`: no `.devcontainer/devcontainer.json` at ref `main`",
    ]);
    assert.equal(r.warnings.length, 1);
    assert.ok(r.warnings[0]!.includes("acme/api: image.ref"), r.warnings[0]!);
  });

  it("R1 over the union: a non-selected member's port name that is the gateway's is refused by planPod", () => {
    const read = podRead(
      [
        { slug: "acme/web", text: web() },
        {
          slug: "acme/api",
          text: memberFile(
            4000,
            "api",
            {
              forwardPorts: [4000, 4001],
              portsAttributes: {
                "4000": { label: "api" },
                "4001": { label: "gateway" },
              },
            },
            {
              ports: {
                api: { public: true, auth: "none", default: true },
                gateway: { public: true, auth: "none" },
              },
            },
          ),
        },
      ],
      { pod: { default: "acme/web" } },
    );
    const spec = withGateway(read.host.spec, "gateway-dev-alice.acme.example");
    assert.throws(() => planPod(read, "alice", spec), ReservedHostnameError);
    assert.throws(() => planPod(read, "alice", spec), {
      message:
        /hostname `gateway-dev-alice\.acme\.example` is reserved by host `acme-hel1` \(its gateway\)/,
    });
    assert.doesNotThrow(() => planPod(read, "bob", spec));
    assert.deepEqual(planPod(read, "alice", read.host.spec).hostnames, [
      "dev-alice.acme.example",
      "gateway-dev-alice.acme.example",
    ]);
  });
});

describe("no public pod hostname without the sign-in gate", () => {
  const check = (read: FleetRead) => {
    const warnings: string[] = [];
    return { errors: fleetCrossCheck(read, warnings), warnings };
  };
  // Ports WITHOUT `auth`: the default, `github`, which only the gateway serves.
  const gatedMember = (port: number, label: string, extra: object = {}) =>
    memberFile(
      port,
      label,
      {},
      {
        ports: { [label]: { public: true, default: true }, ...extra },
      },
    );

  it("a host with no `gateway:` block refuses every routed port left on the default auth — by repo and port, naming both ways out", () => {
    const r = check(
      podRead([
        {
          slug: "acme/web",
          text: memberFile(
            3000,
            "web",
            {
              forwardPorts: [3000, 3001],
              portsAttributes: {
                "3000": { label: "web" },
                "3001": { label: "admin" },
              },
            },
            {
              ports: {
                web: { public: true, default: true },
                admin: { public: true },
              },
            },
          ),
        },
        { slug: "acme/api", text: gatedMember(4000, "api") },
      ]),
    );
    assert.equal(r.errors.length, 2);
    assert.match(
      r.errors[0]!,
      /^acme\/web: host `acme-hel1` has no `gateway:` block, so ports \[web, admin\] would be public with no sign-in/,
    );
    assert.match(
      r.errors[1]!,
      /^acme\/api: host `acme-hel1` has no `gateway:` block, so port \[api\] would be public/,
    );
    assert.ok(r.errors[0]?.includes("Add a `gateway:` block"));
    assert.ok(r.errors[0]?.includes("`auth: none`"));
  });

  it("positive controls: `auth: none` publishes deliberately; a host WITH a gateway gates the default; `ingress: none` has no public hostname to open", () => {
    // memberFile's own port is `auth: none`.
    assert.deepEqual(
      check(podRead([{ slug: "acme/web", text: memberFile(3000, "web") }]))
        .errors,
      [],
    );
    const host = withGateway(
      podRead([{ slug: "acme/web", text: gatedMember(3000, "web") }]).host.spec,
      "api.acme.example",
    );
    assert.deepEqual(
      check(
        podRead([{ slug: "acme/web", text: gatedMember(3000, "web") }], {
          host,
        }),
      ).errors,
      [],
    );
    const tailnetOnly = {
      ...host,
      gateway: undefined,
      ingress: { provider: "none" },
    } as HostSpec;
    assert.deepEqual(
      check(
        podRead([{ slug: "acme/web", text: gatedMember(3000, "web") }], {
          host: tailnetOnly,
        }),
      ).errors,
      [],
    );
  });

  it("provisionPod refuses the same pod before anything on the host changes", async () => {
    const { containerFake, podInputFor } = await import("./helpers.ts");
    const { provisionPod } = await import(
      "../../src/container/pod-provision.ts"
    );
    const f = await containerFake();
    const input = podInputFor(f);
    // The read admitted it (`auth: none`); strip it after the fact, as a
    // caller that never validated could hand the verb.
    for (const m of input.members)
      for (const p of m.manifest.ports) delete p.auth;
    await assert.rejects(provisionPod(input, f.deps), {
      message: /has no `gateway:` block, so ports? \[acme\/(hello|other):/,
    });
    assert.deepEqual(f.sshScripts, []);
  });
});
