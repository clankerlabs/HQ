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
}

export interface MockRun {
  resources: RecordedResource[];
  byName(name: string): RecordedResource;
}

let recorded: RecordedResource[] = [];
let installed = false;

/** Generic fake provider state: every resource's id is `<name>-id` and its state is its inputs. */
function fakeState(
  type: string,
  name: string,
  inputs: Record<string, unknown>,
): { id: string; state: Record<string, unknown> } {
  // The Hetzner firewall's id is numeric on the wire, and the server component parses it.
  if (type === "hcloud:index/firewall:Firewall")
    return { id: "4242", state: inputs };
  // The provider assigns the server's address; the mock hands out a documentation one.
  if (type === "hcloud:index/server:Server")
    return {
      id: `${name}-id`,
      state: { ...inputs, ipv4Address: "203.0.113.7" },
    };
  // A generated value: deterministic per name, so a derived key is stable across a test.
  if (type === "random:index/randomPassword:RandomPassword")
    return {
      id: `${name}-id`,
      state: { ...inputs, result: `fake-${name}-0123456789abcdefghij` },
    };
  // The provider mints the widget's keys.
  if (type === "cloudflare:index/turnstileWidget:TurnstileWidget")
    return {
      id: `${name}-id`,
      state: {
        ...inputs,
        sitekey: `0x-site-${name}`,
        secret: `0x-secret-${name}`,
      },
    };
  return { id: `${name}-id`, state: inputs };
}

export async function installMocks(
  project = "orchestrator-test",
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
      call: () => ({}),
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
    });
    return original(req, cb);
  };
}

interface MonitorReq {
  getType(): string;
  getName(): string;
  getProtect(): boolean | undefined;
  getIgnorechangesList(): string[];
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
