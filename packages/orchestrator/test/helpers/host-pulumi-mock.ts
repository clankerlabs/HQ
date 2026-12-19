import { createHash } from "node:crypto";
import * as pulumi from "@pulumi/pulumi";

/**
 * Run the inline program under `pulumi.runtime.setMocks` — no CLI, no
 * account — and record what Pulumi's own testing seam leaves out: the
 * RESOURCE OPTIONS. `Mocks.newResource` sees only inputs, but the mock
 * monitor's `registerResource` request carries `protect` and
 * `ignoreChanges`, so the monitor is wrapped once per test file to capture
 * them. That is what lets `host-program.test.ts` assert `{ protect: true }`
 * on the data-bearing backends and the gateway record — and its ABSENCE on
 * the server — rather than trust a comment.
 */
interface RecordedResource {
  type: string;
  name: string;
  inputs: Record<string, unknown>;
  protect: boolean;
  ignoreChanges: string[];
  retainOnDelete: boolean;
  /** The provider reference the resource names (`urn::id`), empty for the default one. */
  provider: string;
}

export interface MockRun {
  resources: RecordedResource[];
  byName(name: string): RecordedResource;
}

let recorded: RecordedResource[] = [];
let installed = false;

/** Fake provider state so outputs the program reads (`ipv4Address`, tunnel `id`) resolve. */
function fakeState(
  type: string,
  name: string,
  inputs: Record<string, unknown>,
): { id: string; state: Record<string, unknown> } {
  const id = `${name}-id`;
  switch (type) {
    case "hcloud:index/server:Server":
      return {
        id: "12345678",
        state: { ...inputs, ipv4Address: "203.0.113.10" },
      };
    case "hcloud:index/firewall:Firewall":
      return { id: "987", state: inputs };
    case "cloudflare:index/zeroTrustTunnelCloudflared:ZeroTrustTunnelCloudflared":
      // The tunnel a gateway cluster shares is a second tunnel: its own id, so a record that points at it can be told from one that points at the host's.
      return {
        id:
          name === "host-gateway-tunnel"
            ? "5e9a3b7c-gateway-tunnel-id"
            : "0d7f1c2a-tunnel-id",
        state: inputs,
      };
    case "aws:ec2/instance:Instance":
      return {
        id: "i-0123456789abcdef0",
        state: { ...inputs, publicIp: "198.51.100.200" },
      };
    case "aws:ec2/eip:Eip":
      return {
        id: "eipalloc-1",
        state: { ...inputs, publicIp: "203.0.113.77" },
      };
    case "aws:ec2/securityGroup:SecurityGroup":
      return { id: "sg-0123", state: inputs };
    case "kubernetes:core/v1:Service": {
      // A cluster IP the API would assign, one per Service name, so a value that names it can be read.
      const spec = (inputs.spec ?? {}) as Record<string, unknown>;
      const n =
        [...name].reduce((a, ch) => (a * 31 + ch.charCodeAt(0)) % 250, 7) + 2;
      return {
        id,
        state: {
          ...inputs,
          spec: { ...spec, clusterIP: spec.clusterIP ?? `10.96.0.${n}` },
        },
      };
    }
    case "kubernetes:core/v1:Secret": {
      // The version the API would give the object: it changes when what it holds changes.
      const meta = (inputs.metadata ?? {}) as Record<string, unknown>;
      const version = createHash("sha256")
        .update(JSON.stringify(inputs.stringData ?? {}))
        .digest("hex")
        .slice(0, 8);
      return {
        id,
        state: { ...inputs, metadata: { ...meta, resourceVersion: version } },
      };
    }
    case "random:index/randomBytes:RandomBytes":
      return {
        id,
        state: {
          ...inputs,
          base64: "bW9jay1yYW5kb20tYnl0ZXMtMzItbG9uZy1zdHJpbmc=",
        },
      };
    default:
      return { id, state: inputs };
  }
}

export async function installMocks(
  project = "hq-host",
  stack = "test",
): Promise<void> {
  if (installed) return;
  installed = true;
  await pulumi.runtime.setMocks(
    {
      newResource: (args) => {
        const { id, state } = fakeState(args.type, args.name, args.inputs);
        return { id, state };
      },
      call: (args) =>
        args.token === "aws:ssm/getParameter:getParameter"
          ? { value: `ami-from(${String(args.inputs.name)})` }
          : args.token === "docker:index/getRegistryImage:getRegistryImage"
            ? {
                name: args.inputs.name,
                sha256Digest: `sha256:digest-of(${String(args.inputs.name)})`,
              }
            : {},
    },
    project,
    stack,
    true,
  );
  // Wrap the mock monitor to record options.
  const monitor = pulumi.runtime.getMonitor() as unknown as {
    registerResource: (req: MonitorReq, cb: unknown) => unknown;
  };
  const original = monitor.registerResource.bind(monitor);
  monitor.registerResource = (req, cb) => {
    recorded.push({
      type: req.getType(),
      name: req.getName(),
      inputs: {},
      protect: req.getProtect() === true,
      ignoreChanges: [...req.getIgnorechangesList()],
      retainOnDelete: req.getRetainondelete() === true,
      provider: req.getProvider(),
    });
    return original(req, cb);
  };
}

interface MonitorReq {
  getType(): string;
  getName(): string;
  getProtect(): boolean | undefined;
  getIgnorechangesList(): string[];
  getRetainondelete(): boolean | undefined;
  getProvider(): string;
}

/** Resolve a value that may be an Output. */
export function resolve<T>(
  v: pulumi.Input<T> | undefined,
): Promise<T | undefined> {
  if (v === undefined) return Promise.resolve(undefined);
  // `promise()` is @internal in the d.ts but is the documented way to settle an Output in tests.
  return (
    pulumi.output(v as pulumi.Input<T>) as unknown as { promise(): Promise<T> }
  ).promise();
}

/**
 * Run `program`, then return every registered resource with its RESOLVED
 * inputs (Outputs unwrapped) and options. Inputs are captured from the
 * `newResource` mock args separately from options because the two arrive
 * on different sides of the monitor.
 */
export async function runProgram<O extends Record<string, unknown>>(
  program: () => Promise<O>,
): Promise<{ outputs: O; run: MockRun }> {
  recorded = [];
  const inputsByName = new Map<string, Record<string, unknown>>();
  const monitor = pulumi.runtime.getMonitor() as unknown as { mocks?: unknown };
  // The mock's `newResource` receives deserialised inputs; capture them via a second wrap.
  const m = monitor as unknown as {
    mocks: {
      newResource: (a: {
        type: string;
        name: string;
        inputs: Record<string, unknown>;
      }) => unknown;
    };
  };
  const originalNew = m.mocks.newResource;
  m.mocks.newResource = (a) => {
    inputsByName.set(a.name, a.inputs);
    return originalNew(a);
  };
  try {
    const outputs = await program();
    // Settle every output so all registrations have reached the monitor.
    const settled: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(outputs))
      settled[k] = await resolve(v as pulumi.Input<unknown>);
    await new Promise((r) => setImmediate(r));
    const resources = recorded.map((r) => ({
      ...r,
      inputs: inputsByName.get(r.name) ?? {},
    }));
    return {
      outputs,
      run: {
        resources,
        byName: (name) => {
          const hit = resources.find((r) => r.name === name);
          if (!hit)
            throw new Error(
              `no resource named ${name}; have [${resources.map((r) => r.name).join(", ")}]`,
            );
          return hit;
        },
      },
    };
  } finally {
    m.mocks.newResource = originalNew;
  }
}
