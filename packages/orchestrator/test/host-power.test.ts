import * as path from "node:path";
import { machineProvider } from "../src/providers/machine/index.js";
import { instancesIn } from "../src/providers/machine/aws-power.js";
import type { PowerCall } from "../src/providers/machine/power.js";
import { freshSpec, loadSpec } from "./helpers/specs.js";

const REPO_ROOT = path.resolve(__dirname, "..", "..", "..");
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
    expect(machineProvider(freshSpec()).power).toBeUndefined();
  });

  it("reads each instance's own state", () => {
    expect(instancesIn(described("stopped", "running"))).toEqual([
      { id: "i-00", state: "stopped" },
      { id: "i-01", state: "running" },
    ]);
  });

  it("asks for this host's server by its name, signed, and starts that one", async () => {
    const { call, sent } = calling(described("stopped"));
    expect(await power.state(call)).toBe("stopped");
    await power.start(call);
    const region = spec.machine.aws!.region;
    expect(new Set(sent.map((s) => s.url))).toEqual(
      new Set([`https://ec2.${region}.amazonaws.com/`]),
    );
    expect(sent.map((s) => new URLSearchParams(s.body).get("Action"))).toEqual([
      "DescribeInstances",
      "DescribeInstances",
      "StartInstances",
    ]);
    expect(new URLSearchParams(sent[2]!.body).get("InstanceId.1")).toBe("i-00");
    expect(sent[0]!.authorization).toMatch(/\/ec2\/aws4_request/);
  });

  it("starts nothing when it cannot tell which server is the host's", async () => {
    await expect(
      power.start(calling(described("stopped", "stopped")).call),
    ).rejects.toThrow(/2 instances are named/);
    await expect(power.state(calling(described()).call)).rejects.toThrow(
      /no instance is named/,
    );
  });

  it("says what to do without keys, and what AWS answered, without a secret", async () => {
    const none = calling("", 200, {});
    await expect(power.state(none.call)).rejects.toThrow(
      /set AWS_ACCESS_KEY_ID/,
    );
    expect(none.sent).toEqual([]);
    const refused = power.state(
      calling("<Message>not authorized</Message>", 403).call,
    );
    await expect(refused).rejects.toThrow(/HTTP 403: not authorized/);
    await expect(refused).rejects.not.toThrow(/secret-example/);
  });
});
