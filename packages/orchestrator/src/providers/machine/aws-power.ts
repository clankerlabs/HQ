import { ActionNeededError } from "../../shared/action-needed.ts";
import type { HostSpec } from "../../schema/host.ts";
import { cloudNames } from "../../host/layout.ts";
import { signV4 } from "../secrets/aws-sigv4.ts";
import type { ServerPower } from "./power.ts";

/**
 * The AWS server's power: read it, start it. Stopping is the server's own act (`sync.sleep.stopServer`,
 * host/pod-sleep.sh): an instance that shuts itself down is stopped, not terminated, its disk and its
 * address stay, and the compute bill ends. Two calls of the EC2 query API, signed here: the engine has no AWS SDK.
 */
const VERSION = "2016-11-15";

/** The instance's id and state in a `DescribeInstances` answer; a terminated one is no server of this host. */
export function instancesIn(xml: string): { id: string; state: string }[] {
  return [
    ...xml.matchAll(
      /<instanceId>(i-[0-9a-f]+)<\/instanceId>[\s\S]*?<instanceState>[\s\S]*?<name>([a-z-]+)<\/name>/g,
    ),
  ].map((m) => ({ id: m[1]!, state: m[2]! }));
}

export function awsPower(spec: HostSpec): ServerPower {
  const region = spec.machine.aws!.region;
  const call: (
    params: Record<string, string>,
    c: Parameters<ServerPower["state"]>[0],
  ) => Promise<string> = async (params, c) => {
    const accessKeyId = c.env.AWS_ACCESS_KEY_ID;
    const secretAccessKey = c.env.AWS_SECRET_ACCESS_KEY;
    if (!accessKeyId || !secretAccessKey)
      throw new ActionNeededError(
        `host ${spec.id}: no AWS keys to ask about its server with: set AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY (a profile or a role that only the AWS tools find is not read here), or start the instance \`${cloudNames(spec).server}\` in the AWS console`,
      );
    const url = `https://ec2.${region}.amazonaws.com/`;
    const body = new URLSearchParams({
      ...params,
      Version: VERSION,
    }).toString();
    const { headers } = signV4({
      method: "POST",
      url,
      headers: {
        "content-type": "application/x-www-form-urlencoded; charset=utf-8",
      },
      body,
      region,
      service: "ec2",
      credentials: {
        accessKeyId,
        secretAccessKey,
        sessionToken: c.env.AWS_SESSION_TOKEN,
      },
      now: c.now(),
    });
    const res = await c.fetch(url, { method: "POST", headers, body });
    const text = await res.text();
    if (!res.ok)
      throw new Error(
        `host ${spec.id}: AWS refused ${params.Action} (HTTP ${res.status}${/<Message>([^<]*)<\/Message>/.exec(text)?.[1]?.replace(/^/, ": ") ?? ""})`,
      );
    return text;
  };
  const find: (
    c: Parameters<ServerPower["state"]>[0],
  ) => Promise<{ id: string; state: string }> = async (c) => {
    const found = instancesIn(
      await call(
        {
          Action: "DescribeInstances",
          "Filter.1.Name": "tag:Name",
          "Filter.1.Value.1": cloudNames(spec).server,
          "Filter.2.Name": "instance-state-name",
          "Filter.2.Value.1": "pending",
          "Filter.2.Value.2": "running",
          "Filter.2.Value.3": "stopping",
          "Filter.2.Value.4": "stopped",
        },
        c,
      ),
    );
    if (found.length !== 1)
      throw new Error(
        `host ${spec.id}: ${found.length ? `${found.length} instances are` : "no instance is"} named ${cloudNames(spec).server} in ${region}`,
      );
    return found[0]!;
  };
  return {
    state: async (c) => {
      const { state } = await find(c);
      return state === "running" || state === "pending"
        ? "running"
        : state === "stopping"
          ? "stopping"
          : "stopped";
    },
    start: async (c) => {
      const { id } = await find(c);
      await call({ Action: "StartInstances", "InstanceId.1": id }, c);
    },
  };
}
