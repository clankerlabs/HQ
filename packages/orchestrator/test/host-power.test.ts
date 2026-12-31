import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as path from "node:path";
import { machineProvider } from "../src/providers/machine/index.ts";
import { instancesIn } from "../src/providers/machine/aws-power.ts";
import type { PowerCall } from "../src/providers/machine/power.ts";
import { freshSpec, loadSpec } from "./helpers/specs.ts";

const REPO_ROOT = path.resolve(import.meta.dirname, "..", "..", "..");
const spec = loadSpec(path.join(REPO_ROOT, "examples/.hq/hosts/aws.yml"));

/** The part of a `DescribeInstances` answer that is read, with the state reason after it that is not. */
const described = (...states: string[]) =>
  `<DescribeInstancesResponse><reservationSet>${states
    .map(
      (s, i) =>
        `<item><instancesSet><item><instanceId>i-0${i}</instanceId><imageId>ami-1</imageId><instanceState><code>80</code><name>${s}</name></instanceState><tagSet><item><key>Name</key></item></tagSet></item></instancesSet></item>`,
    )
    .join("")}</reservationSet></DescribeInstancesResponse>`;

const calling = (
  body: string,
  status = 200,
  env: Record<string, string> = {
    AWS_ACCESS_KEY_ID: "AKIDEXAMPLE",
    AWS_SECRET_ACCESS_KEY: "secret-example",
  },
) => {
  const sent: { url: string; body: string; authorization: string }[] = [];
  const call: PowerCall = {
    env,
    now: () => new Date("2026-12-17T00:00:00Z"),
    fetch: async (url, init) => {
      sent.push({
        url,
        body: init?.body ?? "",
        authorization: init?.headers?.authorization ?? "",
      });
      return {
        ok: status === 200,
        status,
        text: async () => body,
        json: async () => ({}),
      } as never;
    },
  };
  return { call, sent };
};

describe("the power of a server that stopped itself (sync.sleep.stopServer)", () => {
  const power = machineProvider(spec).power!(spec);

  it("exists only where a stopped machine is not billed", () => {
    assert.equal(machineProvider(freshSpec()).power, undefined);
  });

  it("reads each instance's own state", () => {
    assert.deepEqual(instancesIn(described("stopped", "running")), [
      { id: "i-00", state: "stopped" },
      { id: "i-01", state: "running" },
    ]);
  });

  it("asks for this host's server by its name, signed, and starts that one", async () => {
    const { call, sent } = calling(described("stopped"));
    assert.equal(await power.state(call), "stopped");
    await power.start(call);
    const region = spec.machine.aws!.region;
    assert.deepEqual(
      new Set(sent.map((s) => s.url)),
      new Set([`https://ec2.${region}.amazonaws.com/`]),
    );
    assert.deepEqual(
      sent.map((s) => new URLSearchParams(s.body).get("Action")),
      ["DescribeInstances", "DescribeInstances", "StartInstances"],
    );
    assert.equal(
      new URLSearchParams(sent[2]!.body).get("InstanceId.1"),
      "i-00",
    );
    assert.match(sent[0]!.authorization, /\/ec2\/aws4_request/);
  });

  it("starts nothing when it cannot tell which server is the host's", async () => {
    await assert.rejects(
      power.start(calling(described("stopped", "stopped")).call),
      { message: /2 instances are named/ },
    );
    await assert.rejects(power.state(calling(described()).call), {
      message: /no instance is named/,
    });
  });

  it("says what to do without keys, and what AWS answered, without a secret", async () => {
    const none = calling("", 200, {});
    await assert.rejects(power.state(none.call), {
      message: /set AWS_ACCESS_KEY_ID/,
    });
    assert.deepEqual(none.sent, []);
    const refused = power.state(
      calling("<Message>not authorized</Message>", 403).call,
    );
    await assert.rejects(refused, { message: /HTTP 403: not authorized/ });
    await assert.rejects(
      refused,
      (e: Error) => !/secret-example/.test(e.message),
    );
  });
});
