import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { assertParts } from "@clankerlabs/common/testing";
import { publishAppRecord, removeAppRecord } from "../src/host/app-record.ts";
import { dnsOwnerTag } from "../src/host/layout.ts";
import { HostSpecSchema, type HostSpec } from "../src/schema/host.ts";
import { exampleHostSpec, TEST_SECRETS } from "./helpers/specs.ts";

/**
 * The web app's public name on a host that serves the app: one tagged record, moved only by a host that serves
 * it, taken over from an untagged record and from nothing else, and given up with the setting or the host.
 */

const base = JSON.parse(JSON.stringify(exampleHostSpec())) as {
  gateway: Record<string, unknown>;
  dns: { zones: string[] };
};
const host = (over: Record<string, unknown> = {}): HostSpec =>
  HostSpecSchema.parse({ ...base, ...over });
const HOSTED = host({ gateway: { ...base.gateway, app: { serve: "host" } } });
const EXTERNAL = host({
  gateway: { ...base.gateway, app: { serve: "external" } },
});
const ZONE = base.dns.zones[0]!;
const NAME = `app.${ZONE}`;
const TARGET = {
  type: "CNAME" as const,
  content: "tid-1.cfargotunnel.com",
  proxied: true,
};
const SECRETS = {
  ...TEST_SECRETS,
  [String(HOSTED.dns.tokenFrom).replace("secret:", "")]: "cf-token",
};

interface Row {
  id: string;
  name: string;
  type: string;
  content: string;
  proxied?: boolean;
  comment?: string;
}

/** A Cloudflare zone in memory: what the writes leave is what a test reads. */
function zone(rows: Row[]) {
  const writes: string[] = [];
  const fetch = async (
    url: string,
    init?: { method?: string; body?: string },
  ) => {
    const method = init?.method ?? "GET";
    const answer = (result: unknown) => ({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ success: true, result }),
    });
    if (url.includes("/zones?name=")) return answer([{ id: "z", name: ZONE }]);
    if (method === "GET") {
      const name = new URL(url).searchParams.get("name");
      return answer(rows.filter((r) => r.name === name));
    }
    writes.push(method);
    const id = url.split("/").pop()!;
    const at = rows.findIndex((r) => r.id === id);
    if (method === "DELETE") rows.splice(at, 1);
    else {
      const row = { id: at < 0 ? "new" : id, ...JSON.parse(init!.body!) };
      if (at < 0) rows.push(row as Row);
      else rows[at] = row as Row;
    }
    return answer({});
  };
  const log: string[] = [];
  const deps = (spec: HostSpec) => ({
    spec,
    secrets: SECRETS,
    fetch,
    log: (l: string) => void log.push(l),
  });
  return { rows, writes, log, deps };
}

const site = (over: Partial<Row> = {}): Row => ({
  id: "r1",
  name: NAME,
  type: "CNAME",
  content: "acme-app.pages.dev",
  proxied: true,
  ...over,
});

describe("the web app's name on a host that serves the app", () => {
  it("is written, tagged as this host's, when the zone holds none; a second converge writes nothing", async () => {
    const z = zone([]);
    await publishAppRecord({ ...z.deps(HOSTED), target: TARGET });
    assert.equal(z.rows.length, 1);
    assertParts(z.rows[0]!, {
      name: NAME,
      ...TARGET,
      comment: dnsOwnerTag(HOSTED),
    });
    await publishAppRecord({ ...z.deps(HOSTED), target: TARGET });
    assert.deepEqual(z.writes, ["POST"]);
  });

  it("moves from a static site no program tagged, and says what it pointed at", async () => {
    const z = zone([site()]);
    await publishAppRecord({ ...z.deps(HOSTED), target: TARGET });
    assert.equal(z.rows.length, 1);
    assertParts(z.rows[0], {
      id: "r1",
      content: TARGET.content,
    });
    assert.ok(
      z.log
        .join("\n")
        .includes(`${NAME} pointed at acme-app.pages.dev (CNAME) until now`),
    );
  });

  for (const [what, row] of [
    ["tagged by another program", site({ comment: "managed-by=someone" })],
    ["an address record", site({ type: "A", content: "203.0.113.7" })],
  ] as [string, Row][])
    it(`leaves a record ${what} alone, with a warning`, async () => {
      const z = zone([{ ...row }]);
      await publishAppRecord({ ...z.deps(HOSTED), target: TARGET });
      assert.deepEqual(z.writes, []);
      assert.deepEqual(z.rows, [row]);
      assert.match(z.log.join("\n"), /::warning::app: .*left as it is/);
    });

  it("is given up when the app is served elsewhere again, and only when it points at this host", async () => {
    const z = zone([]);
    await publishAppRecord({ ...z.deps(HOSTED), target: TARGET });
    await publishAppRecord({ ...z.deps(EXTERNAL), target: TARGET });
    assert.deepEqual(z.rows, []);

    const other = zone([site()]);
    await publishAppRecord({ ...other.deps(EXTERNAL), target: TARGET });
    assert.deepEqual(other.writes, []);
    assert.deepEqual(other.log, []);
  });

  it("does not fail the converge of a host that serves no app when its zone cannot be read", async () => {
    const z = zone([]);
    await publishAppRecord({
      ...z.deps(EXTERNAL),
      fetch: async () => {
        throw new Error("no route");
      },
      target: TARGET,
    });
    assert.match(z.log.join("\n"), /::warning::app: .*no route/);
  });

  it("goes with the host, and a record that is not this host's stays", async () => {
    const z = zone([]);
    await publishAppRecord({ ...z.deps(HOSTED), target: TARGET });
    await removeAppRecord(z.deps(HOSTED));
    assert.deepEqual(z.rows, []);
    const other = zone([site()]);
    await removeAppRecord(other.deps(HOSTED));
    assert.deepEqual(other.rows, [site()]);
  });

  it("is the owner's to write where the engine writes no names", async () => {
    const z = zone([]);
    const {
      tokenFrom: _t,
      records: _r,
      ...dns
    } = base.dns as Record<string, unknown> & { zones: string[] };
    const manual = {
      ...HOSTED,
      dns: { ...dns, provider: "manual" },
    } as unknown as HostSpec;
    await publishAppRecord({ ...z.deps(manual), target: TARGET });
    assert.deepEqual(z.writes, []);
    assert.ok(z.log.join("\n").includes(`${NAME} must resolve to this host`));
  });
});
