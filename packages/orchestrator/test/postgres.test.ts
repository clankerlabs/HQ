import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { assertParts } from "@clankerlabs/common/testing";
import { neonProjectProvider } from "../src/components/postgres.ts";

const base = {
  apiKey: "napi_SECRET",
  name: "clanker-staging",
  region: "aws-eu-central-1",
  pgVersion: 16,
  database: "app",
  role: "app",
  minCu: 0.25,
  maxCu: 1,
  suspendSeconds: 300,
};

type Call = {
  url: string;
  init: { method: string; headers: Record<string, string>; body: string };
};
function stub(responses: { status: number; body: unknown }[]): Call[] {
  const calls: Call[] = [];
  globalThis.fetch = (async (url: string, init: Call["init"]) => {
    calls.push({ url, init });
    const r = responses.shift() ?? { status: 500, body: {} };
    return {
      status: r.status,
      text: async () => JSON.stringify(r.body),
    } as Response;
  }) as typeof fetch;
  return calls;
}

const created = {
  project: { id: "proj-1" },
  connection_uris: [
    {
      connection_uri: "postgres://app:pw@ep-1.neon.tech/app",
      connection_parameters: {
        host: "ep-1.neon.tech",
        pooler_host: "ep-1-pooler.neon.tech",
        role: "app",
        password: "pw",
        database: "app",
      },
    },
  ],
};

describe("the database project provider", () => {
  it("creates the project with its first database and role, bearer auth, no key in the body", async () => {
    const calls = stub([{ status: 201, body: created }]);
    const r = await neonProjectProvider.create!(base);
    assert.equal(calls[0]!.url, "https://console.neon.tech/api/v2/projects");
    assert.equal(calls[0]!.init.method, "POST");
    assert.equal(calls[0]!.init.headers.Authorization, "Bearer napi_SECRET");
    assert.ok(!calls[0]!.init.body.includes("napi_SECRET"));
    const sent = JSON.parse(calls[0]!.init.body).project;
    assert.deepEqual(sent.branch, { database_name: "app", role_name: "app" });
    assert.deepEqual(sent.default_endpoint_settings, {
      autoscaling_limit_min_cu: 0.25,
      autoscaling_limit_max_cu: 1,
      suspend_timeout_seconds: 300,
    });
    assert.equal(r.id, "proj-1");
    assertParts(r.outs, {
      host: "ep-1.neon.tech",
      pooledHost: "ep-1-pooler.neon.tech",
      user: "app",
      password: "pw",
    });
  });

  it("leaves the idle timeout out of the request when none is asked for (a plan may refuse the field)", async () => {
    const calls = stub([{ status: 201, body: created }]);
    const { suspendSeconds: _unset, ...withoutSuspend } = base;
    await neonProjectProvider.create!(withoutSuspend);
    const sent = JSON.parse(calls[0]!.init.body).project;
    assert.deepEqual(sent.default_endpoint_settings, {
      autoscaling_limit_min_cu: 0.25,
      autoscaling_limit_max_cu: 1,
    });
  });

  it("names the failure without the key, and refuses an answer with no connection", async () => {
    stub([{ status: 401, body: { message: "bad key" } }]);
    await assert.rejects(neonProjectProvider.create!(base), {
      message: /\(401\): bad key$/,
    });
    stub([{ status: 201, body: { project: { id: "x" } } }]);
    await assert.rejects(neonProjectProvider.create!(base), {
      message: /no connection/,
    });
  });

  it("replaces on an immutable input, updates in place on a size change, and is quiet when nothing changed", async () => {
    const olds = { ...base, projectId: "proj-1" } as unknown as Parameters<
      NonNullable<typeof neonProjectProvider.diff>
    >[1];
    const same = await neonProjectProvider.diff!("proj-1", olds, base);
    assert.equal(same.changes, false);
    const grown = await neonProjectProvider.diff!("proj-1", olds, {
      ...base,
      maxCu: 2,
    });
    assertParts(grown, { changes: true, replaces: [] });
    assert.equal(grown.replaces!.length, 0);
    const moved = await neonProjectProvider.diff!("proj-1", olds, {
      ...base,
      region: "aws-us-east-2",
    });
    assertParts(moved, {
      changes: true,
      replaces: ["region"],
    });
    assert.equal(moved.replaces!.length, 1);
  });

  it("patches the settings and deletes the project, tolerating one already gone", async () => {
    let calls = stub([{ status: 200, body: {} }]);
    await neonProjectProvider.update!(
      "proj-1",
      base as never,
      {
        ...base,
        maxCu: 2,
      } as never,
    );
    assert.equal(calls[0]!.init.method, "PATCH");
    assert.match(calls[0]!.url, /\/projects\/proj-1$/);
    calls = stub([{ status: 404, body: {} }]);
    assert.equal(
      await neonProjectProvider.delete!("proj-1", base as never),
      undefined,
    );
    stub([{ status: 500, body: { message: "boom" } }]);
    await assert.rejects(neonProjectProvider.delete!("proj-1", base as never), {
      message: /\(500\): boom$/,
    });
  });
});
