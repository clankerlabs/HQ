import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { generateKeyPairSync } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { tempDir } from "@clankerlabs/common/testing";
import { parseFleetText } from "../src/fleet/read.ts";
import { placementTeamsFor } from "../src/fleet/team-membership.ts";
import { fakeFetch, type Route } from "./helpers/fake-fetch.ts";
import { fakeSecretStore } from "./helpers/fake-infra.ts";

/**
 * `placementTeamsFor` WITHOUT an injected token source: the App's id and key
 * are the stored values of the first host in `hosts`, read through the host's
 * secrets provider (the same seam `org-token.test.ts` fakes), and the team's
 * organisation gets its own installation token. Nothing here uses the network.
 */
const PEM = generateKeyPairSync("rsa", {
  modulusLength: 2048,
}).privateKey.export({ type: "pkcs1", format: "pem" }) as string;

const HOST = path.join(
  import.meta.dirname,
  "fixtures",
  "manifests",
  "hosts",
  "acme-hel1.yml",
);

const GATEWAY = (appId: string, key: string) => `gateway:
  host: gw.acme.example
  imageTag: "1"
  appFrom:
    appId: secret:${appId}
    privateKey: secret:${key}
`;

function fleetDir(firstHostExtra = ""): string {
  const dir = tempDir("team-source-");
  fs.mkdirSync(path.join(dir, "hosts"));
  const base = fs.readFileSync(HOST, "utf8");
  fs.writeFileSync(path.join(dir, "hosts", "a.yml"), base + firstHostExtra);
  // The second host would name other secrets: it must never be asked.
  fs.writeFileSync(
    path.join(dir, "hosts", "b.yml"),
    base.replace("id: acme-hel1", "id: acme-b") +
      GATEWAY("otherAppId", "otherAppKey"),
  );
  return dir;
}

const FLEET = `version: 1
hosts:
  a: ./hosts/a.yml
  b: ./hosts/b.yml
place:
  - host: a
    team: acme/platform
  - host: b
    team: partner/guests
  - host: b
pod:
  default: acme/web
repos:
  - url: acme/web
    ref: main
    access:
      github:
        users: [alice]
`;

function fleetOf() {
  const p = parseFleetText(FLEET, "factory.yml");
  if (!p.fleet) throw new Error(p.errors.join("\n"));
  return p.fleet;
}

const routes: Route[] = [
  (c) =>
    /\/orgs\/(acme|partner)\/installation$/.test(c.url)
      ? { body: { id: c.url.includes("/acme/") ? 1 : 2 } }
      : undefined,
  (c) => {
    const m = /\/app\/installations\/(\d)\/access_tokens$/.exec(c.url);
    return m ? { status: 201, body: { token: `ghs_${m[1]}` } } : undefined;
  },
  (c) => {
    const m = /\/orgs\/([^/]+)\/teams\/([^/]+)\/members/.exec(c.url);
    return m
      ? { body: [{ login: m[1] === "acme" ? "Alice" : "Bob" }] }
      : undefined;
  },
];

function source(dir: string, store: Record<string, string>) {
  const f = fakeFetch(routes);
  const infra = fakeSecretStore({ ...store });
  return {
    f,
    infra,
    src: {
      deps: {
        env: { REPLICATOR_STATE_TOKEN: "state-x" } as NodeJS.ProcessEnv,
        fetch: f.fetch,
        infra: infra.io,
        root: dir,
      },
      baseDir: dir,
      label: "factory.yml",
    },
  };
}

describe("`place` by team, reading the App from the first host's stored values", () => {
  it("asks the first host for the default App secrets, and mints one installation token per organisation", async () => {
    const dir = fleetDir();
    const s = source(dir, {
      gatewayAppId: "1234567",
      gatewayAppPrivateKey: PEM,
      // The second host's names are present too and are never used.
      otherAppId: "9",
      otherAppKey: "x",
    });
    const teams = await placementTeamsFor(fleetOf(), s.src);
    assert.deepEqual([...teams!.keys()], ["acme/platform", "partner/guests"]);
    assert.deepEqual(teams!.get("acme/platform"), new Set(["alice"]));
    assert.deepEqual(teams!.get("partner/guests"), new Set(["bob"]));
    assert.deepEqual(
      s.f.calls
        .map((c) => `${c.method} ${c.url}`)
        .filter((u) => /github/.test(u)),
      [
        "GET https://api.github.com/orgs/acme/installation",
        "POST https://api.github.com/app/installations/1/access_tokens",
        "GET https://api.github.com/orgs/acme/teams/platform/members?per_page=100&page=1",
        "GET https://api.github.com/orgs/partner/installation",
        "POST https://api.github.com/app/installations/2/access_tokens",
        "GET https://api.github.com/orgs/partner/teams/guests/members?per_page=100&page=1",
      ],
    );
    const members = s.f.calls.filter((c) => c.url.includes("/members"));
    assert.deepEqual(
      members.map((c) => c.headers.Authorization),
      ["Bearer ghs_1", "Bearer ghs_2"],
    );
    const mint = s.f.calls.find((c) => c.url.endsWith("/access_tokens"))!;
    assert.deepEqual(JSON.parse(mint.body!), {
      permissions: { members: "read" },
    });
    // The App's JWT was signed with the stored id and key.
    assert.match(
      s.f.calls[0]!.headers.Authorization!,
      /^Bearer [\w-]+\.[\w-]+\.[\w-]+$/,
    );
    const iss = JSON.parse(
      Buffer.from(
        s.f.calls[0]!.headers.Authorization!.split(".")[1]!,
        "base64url",
      ).toString("utf8"),
    ).iss;
    assert.equal(iss, "1234567");
  });

  it("a host's own `gateway.appFrom` names the secrets asked for", async () => {
    const dir = fleetDir(GATEWAY("acmeAppId", "acmeAppKey"));
    const s = source(dir, {
      acmeAppId: "7654321",
      acmeAppKey: PEM,
      gatewayAppId: "1",
      gatewayAppPrivateKey: "not-a-key",
    });
    const teams = await placementTeamsFor(fleetOf(), s.src);
    assert.deepEqual(teams!.get("acme/platform"), new Set(["alice"]));
    const iss = JSON.parse(
      Buffer.from(
        s.f.calls[0]!.headers.Authorization!.split(".")[1]!,
        "base64url",
      ).toString("utf8"),
    ).iss;
    assert.equal(iss, "7654321");
  });

  it("a missing secret refuses naming the secret and the host, before any GitHub call", async () => {
    const noKey = source(fleetDir(), { gatewayAppId: "1234567" });
    await assert.rejects(placementTeamsFor(fleetOf(), noKey.src), {
      message: /stored with host `a`.*gatewayAppPrivateKey/s,
    });
    assert.deepEqual(noKey.f.calls, []);

    const custom = source(fleetDir(GATEWAY("acmeAppId", "acmeAppKey")), {
      gatewayAppId: "1",
      gatewayAppPrivateKey: PEM,
    });
    await assert.rejects(placementTeamsFor(fleetOf(), custom.src), {
      message: /stored with host `a`.*acmeAppId.*acmeAppKey/s,
    });
    assert.deepEqual(custom.f.calls, []);
  });
});
