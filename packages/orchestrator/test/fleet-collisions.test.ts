import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import * as fs from "node:fs";
import * as path from "node:path";
import * as yaml from "yaml";
import { tempDir, assertParts } from "@clankerlabs/common/testing";
import { run } from "../src/cli.ts";
import {
  clusterPrefixOf,
  compareClusters,
  describeCollision,
  findCollisions,
  hostFacts,
  type Collision,
  type FleetFacts,
  type HostFacts,
} from "../src/fleet/collisions.ts";
import { HostSpecSchema, type HostSpec } from "../src/schema/host.ts";
import { acmeHost, memberFile } from "./helpers/pod-read.ts";
import { recordedIo } from "./helpers/io.ts";

/**
 * Two teams on one account. A team is a fleet: each is correct alone, and what
 * two of them cannot share is only visible when both are read together. Every
 * clash kind has a test with two fleets, two fleets with distinct team
 * literals pass, and every message names both files and the field of each.
 */

/** The fixture host, as team `name` would write it: its own id, prefix and names. */
function teamHost(name: string, over: Record<string, unknown> = {}): HostFacts {
  return hostFacts(
    `hosts/${name}.yml`,
    HostSpecSchema.parse({
      ...acmeHost(),
      id: `${name}-hel1`,
      namePrefix: `${name}-dev`,
      ...over,
    }),
  );
}

/** A pod fleet as `name` writes it: the team literal in every template. */
function podTeam(
  name: string,
  over: { default?: string; port?: string; device?: string } = {},
  host: HostFacts = teamHost(name),
): FleetFacts {
  return {
    file: `${name}/.hq/factory.yml`,
    pod: {
      hostnames: {
        default: over.default ?? `dev-{user}-${name}.{zone}`,
        port: over.port ?? `{port}-dev-{user}-${name}.{zone}`,
      },
      tailscaleHostname: over.device ?? `dev-{user}-${name}`,
    },
    hosts: [host],
    entries: [],
  };
}

const kinds = (cs: Collision[]) => cs.map((c) => c.kind);

describe("two teams that keep their own literals", () => {
  it("pass: distinct pod templates, hosts, state stacks and prefixes clash on nothing", () => {
    const acme = podTeam("acme");
    const beta = podTeam("beta");
    assert.deepEqual(findCollisions([acme, beta]), []);
  });

  it("pass with three fleets, every pair compared", () => {
    assert.deepEqual(
      findCollisions([podTeam("acme"), podTeam("beta"), podTeam("gamma")]),
      [],
    );
  });
});

describe("pod project name", () => {
  it("clashes when two fleets keep the default `dev-{user}` on one state", () => {
    const acme = podTeam("acme", { default: "dev-{user}.{zone}" });
    const beta = podTeam("beta", { default: "dev-{user}.{zone}" });
    const found = findCollisions([acme, beta]).filter(
      (c) => c.kind === "pod-project",
    );
    assert.equal(found.length, 1);
    const c = found[0]!;
    assertParts(c.a, {
      file: "acme/.hq/factory.yml",
      field: "pod.hostnames.default",
      value: "dev-{user}.{zone}",
    });
    assertParts(c.b, {
      file: "beta/.hq/factory.yml",
      field: "pod.hostnames.default",
    });
    assert.ok(c.detail.includes("acme-hosts-pods/dev-{user}"), c.detail);
  });

  it("compares the first label, whatever follows it", () => {
    const acme = podTeam("acme", { default: "dev-{user}-x.{zone}" });
    const beta = podTeam("beta", { default: "dev-{user}-x.eu.{zone}" });
    assert.ok(kinds(findCollisions([acme, beta])).includes("pod-project"));
  });

  it("is not a clash on two different state accounts", () => {
    const other = teamHost("beta", {
      state: {
        backend: "r2",
        accountId: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        app: "acme-hosts",
      },
    });
    const found = findCollisions([
      podTeam("acme", { default: "dev-{user}.{zone}" }),
      podTeam("beta", { default: "dev-{user}.{zone}" }, other),
    ]);
    assert.ok(!kinds(found).includes("pod-project"));
  });

  it("is not a clash under two different state apps", () => {
    const other = teamHost("beta", {
      state: { ...acmeHost().state, app: "beta-hosts" },
    });
    const found = findCollisions([
      podTeam("acme", { default: "dev-{user}.{zone}" }),
      podTeam("beta", { default: "dev-{user}.{zone}" }, other),
    ]);
    assert.ok(!kinds(found).includes("pod-project"));
  });
});

describe("tailnet device name", () => {
  it("clashes when the templates render the same", () => {
    const found = findCollisions([
      podTeam("acme", { device: "dev-{user}" }),
      podTeam("beta", { device: "dev-{user}" }),
    ]).filter((c) => c.kind === "tailnet-device");
    assert.equal(found.length, 1);
    assertParts(found[0]!.a, {
      file: "acme/.hq/factory.yml",
      field: "pod.tailscale.hostname",
      value: "dev-{user}",
    });
    assertParts(found[0]!.b, {
      file: "beta/.hq/factory.yml",
      field: "pod.tailscale.hostname",
    });
  });

  it("passes with a team literal in one of them", () => {
    const found = findCollisions([
      podTeam("acme", { device: "dev-{user}" }),
      podTeam("beta", { device: "dev-{user}-beta" }),
    ]);
    assert.ok(!kinds(found).includes("tailnet-device"));
  });
});

describe("public names under a shared zone", () => {
  it("clash on the pod apex and the port names", () => {
    const found = findCollisions([
      podTeam("acme", {
        default: "dev-{user}.{zone}",
        port: "{port}-dev-{user}.{zone}",
      }),
      podTeam("beta", {
        default: "dev-{user}.{zone}",
        port: "{port}-dev-{user}.{zone}",
      }),
    ]).filter((c) => c.kind === "dns-name");
    assert.deepEqual(found.map((c) => c.a.field).sort(), [
      "pod.hostnames.default",
      "pod.hostnames.port",
    ]);
    assert.equal(found[0]!.a.file, "acme/.hq/factory.yml");
    assert.equal(found[0]!.b.file, "beta/.hq/factory.yml");
    assert.equal(found[0]!.a.value, "dev-{user}.acme.example");
  });

  it("are not a clash when the zones differ", () => {
    const beta = teamHost("beta", {
      dns: { ...acmeHost().dns, zones: ["beta.example"] },
    });
    const found = findCollisions([
      podTeam("acme", { default: "dev-{user}.{zone}" }),
      podTeam("beta", { default: "dev-{user}.{zone}" }, beta),
    ]);
    assert.ok(!kinds(found).includes("dns-name"));
  });

  it("clash on a single-container entry's `hostnames`, named by entry and file", () => {
    const entry = (slug: string) => ({
      slug,
      devcontainerPath: ".devcontainer/devcontainer.json",
      default: "{user}-app.{zone}",
      port: "{port}-{user}-app.{zone}",
    });
    const acme: FleetFacts = {
      file: "acme/.hq/factory.yml",
      hosts: [teamHost("acme")],
      entries: [entry("acme/app")],
    };
    const beta: FleetFacts = {
      file: "beta/.hq/factory.yml",
      hosts: [teamHost("beta")],
      entries: [entry("beta/web")],
    };
    const found = findCollisions([acme, beta]).filter(
      (c) => c.kind === "dns-name",
    );
    assert.ok(found.length > 0);
    assert.ok(found[0]!.a.field.includes("acme/app"));
    assert.ok(found[0]!.a.field.includes("hostnames.default"));
    assert.ok(found[0]!.b.field.includes("beta/web"));
    assert.equal(found[0]!.a.file, "acme/.hq/factory.yml");
    assert.equal(found[0]!.b.file, "beta/.hq/factory.yml");
  });

  it("pass for entries with their own names", () => {
    const acme: FleetFacts = {
      file: "acme/.hq/factory.yml",
      hosts: [teamHost("acme")],
      entries: [
        {
          slug: "acme/app",
          devcontainerPath: "d.json",
          default: "{user}-acme.{zone}",
          port: "{port}-{user}-acme.{zone}",
        },
      ],
    };
    const beta: FleetFacts = {
      file: "beta/.hq/factory.yml",
      hosts: [teamHost("beta")],
      entries: [
        {
          slug: "beta/app",
          devcontainerPath: "d.json",
          default: "{user}-beta.{zone}",
          port: "{port}-{user}-beta.{zone}",
        },
      ],
    };
    assert.deepEqual(findCollisions([acme, beta]), []);
  });
});

describe("gateway names and origins", () => {
  const gateway = (host: string) => ({
    host,
    imageTag: "1.0.0",
  });

  it("clash on one gateway host, naming both host specs", () => {
    const a = teamHost("acme", { gateway: gateway("api.acme.example") });
    const b = teamHost("beta", { gateway: gateway("api.acme.example") });
    const found = findCollisions([
      podTeam("acme", {}, a),
      podTeam("beta", {}, b),
    ]).filter(
      (c) => c.kind === "gateway-origin" && c.a.field === "gateway.host",
    );
    assert.equal(found.length, 1);
    assertParts(found[0]!.a, {
      file: "hosts/acme.yml",
      field: "gateway.host",
      value: "api.acme.example",
    });
    assertParts(found[0]!.b, {
      file: "hosts/beta.yml",
      field: "gateway.host",
    });
  });

  it("clash on the app origin two gateways in one first zone both point people to", () => {
    const a = teamHost("acme", { gateway: gateway("api.acme.example") });
    const b = teamHost("beta", { gateway: gateway("api-beta.acme.example") });
    const found = findCollisions([
      podTeam("acme", {}, a),
      podTeam("beta", {}, b),
    ]).filter((c) => c.kind === "gateway-origin");
    assert.equal(found.length, 1);
    assert.ok(found[0]!.a.field.includes("dns.zones[0]"));
    assert.equal(found[0]!.a.value, "app.acme.example");
  });

  it("pass with a gateway name and a first zone of their own", () => {
    const a = teamHost("acme", { gateway: gateway("api.acme.example") });
    const b = teamHost("beta", {
      gateway: gateway("api.beta.example"),
      dns: { ...acmeHost().dns, zones: ["beta.example"] },
    });
    assert.deepEqual(
      findCollisions([podTeam("acme", {}, a), podTeam("beta", {}, b)]),
      [],
    );
  });

  it("a host with `gateway.remote` claims no gateway name", () => {
    const a = teamHost("acme", { gateway: gateway("api.acme.example") });
    const b = teamHost("beta", {
      gateway: { ...gateway("api.acme.example"), remote: true },
      dns: { ...acmeHost().dns, zones: ["beta.example", "acme.example"] },
    });
    const found = findCollisions([
      podTeam("acme", {}, a),
      podTeam("beta", {}, b),
    ]);
    assert.ok(!kinds(found).includes("gateway-origin"));
  });
});

describe("the orchestrator state and the host's names", () => {
  it("clash on one state stack: two fleets on one host spec", () => {
    const one = teamHost("acme");
    const found = findCollisions([
      podTeam("acme", {}, one),
      podTeam("beta", {}, { ...one, file: "shared/host.yml" }),
    ]).filter((c) => c.kind === "state-stack");
    assert.equal(found.length, 1);
    assertParts(found[0]!.a, {
      file: "hosts/acme.yml",
      field: "state.app and id",
      value: "acme-hosts/acme-hel1",
    });
    assert.equal(found[0]!.b.file, "shared/host.yml");
  });

  it("clash on one host id in two state homes (the device and the ownership tag)", () => {
    const a = teamHost("acme", { id: "dev-hel1" });
    const b = teamHost("beta", {
      id: "dev-hel1",
      state: {
        backend: "r2",
        accountId: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
        app: "acme-hosts",
      },
    });
    const found = findCollisions([
      podTeam("acme", {}, a),
      podTeam("beta", {}, b),
    ]);
    const c = found.find((x) => x.kind === "host-id")!;
    assertParts(c.a, { file: "hosts/acme.yml", field: "id" });
    assertParts(c.b, { file: "hosts/beta.yml", field: "id" });
    assert.ok(!kinds(found).includes("state-stack"));
  });

  it("clash on one namePrefix with one machine provider", () => {
    const a = teamHost("acme", { namePrefix: "dev" });
    const b = teamHost("beta", { namePrefix: "dev" });
    const found = findCollisions([
      podTeam("acme", {}, a),
      podTeam("beta", {}, b),
    ]);
    const c = found.find((x) => x.kind === "name-prefix")!;
    assertParts(c.a, {
      file: "hosts/acme.yml",
      field: "namePrefix",
    });
    assertParts(c.b, {
      file: "hosts/beta.yml",
      field: "namePrefix",
    });
  });

  it("do not clash across a multi-host fleet's own hosts", () => {
    const solo: FleetFacts = {
      ...podTeam("acme"),
      hosts: [teamHost("acme"), teamHost("acme2")],
    };
    assert.deepEqual(findCollisions([solo]), []);
  });
});

describe("the gateway cluster's prefix and key", () => {
  const c = (bucket: string, prefix: string, keyRef: string) => ({
    bucket,
    prefix,
    keyRef,
  });

  it("one bucket with a prefix each and a key each passes", () => {
    assert.deepEqual(
      compareClusters(
        c("hq", "acme", "AcmeClusterKey"),
        c("hq", "beta", "BetaClusterKey"),
      ),
      [],
    );
  });

  it("the same prefix on one bucket clashes", () => {
    assert.deepEqual(
      compareClusters(c("hq", "gw", "AcmeKey"), c("hq", "gw", "BetaKey")),
      ["cluster-prefix"],
    );
  });

  it("a prefix inside another clashes, and the whole bucket overlaps every prefix", () => {
    assert.deepEqual(
      compareClusters(c("hq", "gw", "A"), c("hq", "gw/beta", "B")),
      ["cluster-prefix"],
    );
    assert.deepEqual(compareClusters(c("hq", "", "A"), c("hq", "beta", "B")), [
      "cluster-prefix",
    ]);
    // `gw` is not a path prefix of `gw2`
    assert.deepEqual(
      compareClusters(c("hq", "gw", "A"), c("hq", "gw2", "B")),
      [],
    );
  });

  it("the same stored key name clashes, with or without the same prefix", () => {
    assert.deepEqual(
      compareClusters(
        c("hq", "acme", "ClusterKey"),
        c("hq", "beta", "ClusterKey"),
      ),
      ["cluster-key"],
    );
    assert.deepEqual(
      compareClusters(c("hq", "gw", "ClusterKey"), c("hq", "gw", "ClusterKey")),
      ["cluster-prefix", "cluster-key"],
    );
  });

  it("two buckets share nothing", () => {
    assert.deepEqual(
      compareClusters(c("hq-a", "gw", "Key"), c("hq-b", "gw", "Key")),
      [],
    );
  });

  it("findCollisions reports both, each naming its host spec and field", () => {
    const a = {
      ...teamHost("acme"),
      cluster: c("hq", "gw", "ClusterKey"),
    };
    const b = {
      ...teamHost("beta"),
      cluster: c("hq", "gw", "ClusterKey"),
    };
    const found = findCollisions([
      podTeam("acme", {}, a),
      podTeam("beta", {}, b),
    ]);
    const prefix = found.find((x) => x.kind === "cluster-prefix")!;
    const key = found.find((x) => x.kind === "cluster-key")!;
    assertParts(prefix.a, {
      file: "hosts/acme.yml",
      field: "gateway.cluster.bucket",
      value: "hq/gw/",
    });
    assert.equal(prefix.b.file, "hosts/beta.yml");
    assertParts(key.a, {
      file: "hosts/acme.yml",
      field: "gateway.cluster.keyFrom",
      value: "ClusterKey",
    });
    assert.equal(key.b.file, "hosts/beta.yml");
  });

  it("a host spec with no cluster block answers undefined", () => {
    assert.equal(clusterPrefixOf(acmeHost()), undefined);
    assert.equal(
      clusterPrefixOf({
        ...acmeHost(),
        gateway: { host: "api.acme.example", imageTag: "1" },
      } as HostSpec),
      undefined,
    );
  });

  it("reads the block as the preflight does: the prefix is in the bucket, or the gateway's own host name", () => {
    const withCluster = (cluster: unknown) =>
      ({
        ...acmeHost(),
        gateway: { host: "api.acme.example", imageTag: "1", cluster },
      }) as unknown as HostSpec;
    assert.deepEqual(
      clusterPrefixOf(
        withCluster({ bucket: "s3://hq/gw/", keyFrom: "secret:Key" }),
      ),
      { bucket: "hq", prefix: "gw", keyRef: "Key" },
    );
    assert.deepEqual(
      clusterPrefixOf(withCluster({ bucket: "s3://hq/gw/beta/" })),
      { bucket: "hq", prefix: "gw/beta", keyRef: "gatewayClusterKey" },
    );
    // no prefix: the gateway's own public host, so two gateways on one bucket never share one
    assert.deepEqual(clusterPrefixOf(withCluster({ bucket: "s3://hq/" })), {
      bucket: "hq",
      prefix: "api.acme.example",
      keyRef: "gatewayClusterKey",
    });
  });
});

describe("the message", () => {
  it("names both files, the field of each and what to change", () => {
    const [c] = findCollisions([
      podTeam("acme", { device: "dev-{user}" }),
      podTeam("beta", { device: "dev-{user}" }),
    ]).filter((x) => x.kind === "tailnet-device");
    const line = describeCollision(c!);
    assert.ok(
      line.includes(
        "acme/.hq/factory.yml (pod.tailscale.hostname: `dev-{user}`)",
      ),
      line,
    );
    assert.ok(
      line.includes(
        "beta/.hq/factory.yml (pod.tailscale.hostname: `dev-{user}`)",
      ),
      line,
    );
    assert.ok(line.includes("tailnet device name"), line);
    assert.ok(line.includes("Put each team's own literal"), line);
  });
});

/** A team's repository: `.hq/factory.yml`, `.hq/hosts/<name>.yml`, a pod fleet with its own templates. */
function writeTeam(
  root: string,
  name: string,
  over: {
    podDefault?: string;
    device?: string;
    hostId?: string;
    prefix?: string;
  } = {},
): string {
  const dir = path.join(root, name, ".hq");
  fs.mkdirSync(path.join(dir, "hosts"), { recursive: true });
  const host = {
    ...acmeHost(),
    id: over.hostId ?? `${name}-hel1`,
    namePrefix: over.prefix ?? `${name}-dev`,
  };
  fs.writeFileSync(
    path.join(dir, "hosts", `${name}.yml`),
    yaml.stringify(host),
  );
  fs.writeFileSync(
    path.join(dir, "factory.yml"),
    yaml.stringify({
      version: 1,
      host: `./hosts/${name}.yml`,
      pod: {
        hostnames: {
          default: over.podDefault ?? `dev-{user}-${name}.{zone}`,
          port: `{port}-${over.podDefault ? "dev-{user}" : `dev-{user}-${name}`}.{zone}`,
        },
        tailscale: { hostname: over.device ?? `dev-{user}-${name}` },
      },
      repos: [
        {
          url: `https://github.com/${name}/app`,
          ref: "main",
          access: { github: { org: name } },
        },
      ],
    }),
  );
  return path.join(dir, "factory.yml");
}

describe("orchestrator validate --against", () => {
  let root: string;
  beforeEach(() => {
    root = tempDir("orchestrator-collisions-");
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  it("exits 0 for two teams with their own literals", async () => {
    const acme = writeTeam(root, "acme");
    const beta = writeTeam(root, "beta");
    const { io: i, out, err } = recordedIo();
    const code = await run(["validate", acme, "--against", beta], i);
    assert.deepEqual(err, []);
    assert.equal(code, 0);
    assert.ok(out.join("\n").includes("no collisions"));
  });

  it("exits 1 and names both fleet files and the field when two teams keep the defaults", async () => {
    const acme = writeTeam(root, "acme", {
      podDefault: "dev-{user}.{zone}",
      device: "dev-{user}",
    });
    const beta = writeTeam(root, "beta", {
      podDefault: "dev-{user}.{zone}",
      device: "dev-{user}",
    });
    const { io: i, err } = recordedIo();
    const code = await run(["validate", acme, "--against", beta], i);
    const text = err.join("\n");
    assert.equal(code, 1);
    assert.ok(text.includes("pod project name"), text);
    assert.ok(text.includes("tailnet device name"), text);
    assert.ok(text.includes("public name"), text);
    for (const file of [acme, beta]) assert.ok(text.includes(file), text);
    assert.ok(text.includes("pod.hostnames.default"), text);
    assert.ok(text.includes("pod.tailscale.hostname"), text);
  });

  it("names the host spec file for a clash in a host field", async () => {
    const acme = writeTeam(root, "acme", { prefix: "dev" });
    const beta = writeTeam(root, "beta", { prefix: "dev" });
    const { io: i, err } = recordedIo();
    const code = await run(["validate", acme, "--against", beta], i);
    const text = err.join("\n");
    assert.equal(code, 1);
    assert.ok(text.includes("cloud resource prefix"), text);
    assert.ok(text.includes("acme.yml (namePrefix: `dev`)"), text);
    assert.ok(text.includes("beta.yml (namePrefix: `dev`)"), text);
  });

  it("compares every pair when --against repeats", async () => {
    const acme = writeTeam(root, "acme");
    const beta = writeTeam(root, "beta");
    const gamma = writeTeam(root, "gamma", { hostId: "beta-hel1" });
    const { io: i, err } = recordedIo();
    const code = await run(
      ["validate", acme, "--against", beta, "--against", gamma],
      i,
    );
    const text = err.join("\n");
    assert.equal(code, 1);
    // beta and gamma clash with each other; acme is clean against both
    assert.ok(text.includes("beta-hel1"), text);
    assert.ok(
      text.includes(path.join(root, "beta", ".hq", "hosts", "beta.yml")),
      text,
    );
  });

  it("--json prints the files, the collisions and the notes", async () => {
    const acme = writeTeam(root, "acme", { podDefault: "dev-{user}.{zone}" });
    const beta = writeTeam(root, "beta", { podDefault: "dev-{user}.{zone}" });
    const { io: i, out } = recordedIo();
    const code = await run(["validate", acme, "--against", beta, "--json"], i);
    assert.equal(code, 1);
    const report = JSON.parse(out.join("")) as {
      ok: boolean;
      files: string[];
      collisions: Collision[];
    };
    assert.equal(report.ok, false);
    assert.deepEqual(report.files, [acme, beta]);
    assert.ok(report.collisions.map((c) => c.kind).includes("pod-project"));
    assert.notEqual(report.collisions[0]!.a.file, undefined);
  });

  it("exits 1 naming the file when a fleet cannot be read", async () => {
    const acme = writeTeam(root, "acme");
    const { io: i, err } = recordedIo();
    const missing = path.join(root, "nobody", ".hq", "factory.yml");
    const code = await run(["validate", acme, "--against", missing], i);
    assert.equal(code, 1);
    assert.ok(err.join("\n").includes(missing));
  });

  it("exits 2 for a usage mistake: no file, the same file twice, a flag that does not go with it", async () => {
    const acme = writeTeam(root, "acme");
    const beta = writeTeam(root, "beta");
    const bare = recordedIo();
    assert.equal(await run(["validate", acme, "--against"], bare.io), 2);
    assert.ok(bare.err.join("\n").includes("--against needs a value"));
    const twice = recordedIo();
    assert.equal(await run(["validate", acme, "--against", acme], twice.io), 2);
    const mixed = recordedIo();
    assert.equal(
      await run(["validate", acme, "--against", beta, "--siblings"], mixed.io),
      2,
    );
    assert.ok(mixed.err.join("\n").includes("--siblings"));
  });

  it("a fleet without `pod:` is read from its checkouts: entry names that match clash, a checkout that is missing is a note", async () => {
    const single = (name: string, repo: string, hostnames: string) => {
      const dir = path.join(root, name, ".hq");
      fs.mkdirSync(path.join(dir, "hosts"), { recursive: true });
      fs.writeFileSync(
        path.join(dir, "hosts", `${name}.yml`),
        yaml.stringify({
          ...acmeHost(),
          id: `${name}-hel1`,
          namePrefix: `${name}-dev`,
        }),
      );
      fs.writeFileSync(
        path.join(dir, "factory.yml"),
        yaml.stringify({
          version: 1,
          host: `./hosts/${name}.yml`,
          repos: [
            {
              url: `https://github.com/${name}/${repo}`,
              ref: "main",
              access: { github: { org: name } },
            },
          ],
        }),
      );
      if (repo !== "missing") {
        const checkout = path.join(root, repo);
        fs.mkdirSync(path.join(checkout, ".git"), { recursive: true });
        fs.mkdirSync(path.join(checkout, ".devcontainer"), { recursive: true });
        fs.writeFileSync(
          path.join(checkout, ".devcontainer", "devcontainer.json"),
          memberFile(3000, "app", {}, { hostnames: { default: hostnames } }),
        );
      }
      return path.join(dir, "factory.yml");
    };
    const acme = single("acme", "app-one", "{user}-app.{zone}");
    const beta = single("beta", "app-two", "{user}-app.{zone}");
    const { io: i, err } = recordedIo();
    assert.equal(await run(["validate", acme, "--against", beta], i), 1);
    const text = err.join("\n");
    assert.ok(text.includes("public name"), text);
    assert.ok(text.includes("acme/app-one"), text);
    assert.ok(text.includes("beta/app-two"), text);
    assert.ok(
      text.includes("customizations.orchestrator.hostnames.default"),
      text,
    );

    // distinct names pass; a repository that is not checked out is a note
    const gamma = single("gamma", "app-three", "{user}-gamma.{zone}");
    const delta = single("delta", "missing", "unused.{zone}");
    const clean = recordedIo();
    assert.equal(
      await run(["validate", gamma, "--against", delta], clean.io),
      0,
    );
    assert.ok(clean.err.join("\n").includes("delta/missing"));
    assert.ok(clean.err.join("\n").includes("not compared"));
  });

  it("the usage names the flag", async () => {
    const { io: i, out } = recordedIo();
    await run(["help"], i);
    assert.ok(out.join("\n").includes("--against"));
  });
});
