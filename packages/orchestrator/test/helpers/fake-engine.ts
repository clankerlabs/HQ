import * as path from "node:path";
import type { HostEngineDeps, StackHandle } from "../../src/host/engine.js";
import { TAILSCALE_PROBE } from "../../src/host/engine.js";
import { fakeFetch, tailscaleOAuthRoute, type Route } from "./fake-fetch.js";
import { fakeSecretStore } from "./fake-store.js";
import type { TailscaleCli } from "../../src/host/tailnet.js";
import { DEV_HOST_ID, REPO_ROOT, TEST_SECRETS } from "./specs.js";

/** A runner on the tailnet with the host as its one peer. */
const runningTailnet: TailscaleCli = {
  run: async (args) =>
    args[0] === "status"
      ? {
          code: 0,
          out: JSON.stringify({
            BackendState: "Running",
            Self: { DNSName: "runner.tail.ts.net." },
            Peer: {
              n1: {
                DNSName: `${DEV_HOST_ID}.tail.ts.net.`,
                HostName: DEV_HOST_ID,
                TailscaleIPs: ["100.64.0.9"],
                Online: true,
              },
            },
          }),
          err: "",
        }
      : { code: 1, out: "", err: `unexpected ${args.join(" ")}` },
};

/** Minimal happy-path deps for the CLI tests (host-engine.test.ts has the detailed one). */
export function fakeDeps(
  opts: {
    routes?: Route[];
    /** The runner is already on the tailnet and the host is a peer: `host up` ends with 22 closed. */
    tailnet?: boolean;
  } = {},
): HostEngineDeps & { storeCalls: string[][] } {
  const outputs = {
    serverIp: "203.0.113.10",
    tunnelId: "tid-1",
    tailscaleHostname: DEV_HOST_ID,
    hostSpec: {},
  };
  const handle: StackHandle = {
    preview: async () => ({
      steps: [["update", "hcloud:index/server:Server", "urn:x"]],
      summary: {},
    }),
    up: async () => outputs,
    destroy: async () => ({ steps: [] }),
    outputs: async () => outputs,
    hostConfig: async () => DEV_HOST_ID,
    export: async () => ({ resources: [] }),
  };
  const ff = fakeFetch([
    ...(opts.routes ?? []),
    tailscaleOAuthRoute(
      {
        clientId: TEST_SECRETS.tailscaleOAuthClientId!,
        clientSecret: TEST_SECRETS.tailscaleOAuthClientSecret!,
      },
      "t",
    ),
    (c) =>
      c.url.endsWith("/tailnet/-/keys")
        ? { body: { key: "tskey-auth-x" } }
        : undefined,
    (c) =>
      c.url.endsWith("/tailnet/-/devices")
        ? { body: { devices: [] } }
        : undefined,
    (c) =>
      /\/cfd_tunnel\/[^/]+\/token$/.test(c.url)
        ? { body: { success: true, result: "eyJ" } }
        : undefined,
    // The gateway record's zone (the committed host has a `gateway:` block).
    (c) =>
      c.url.includes("/zones?name=example.com")
        ? {
            body: {
              success: true,
              result: [{ id: "zid", name: "example.com" }],
            },
          }
        : undefined,
    // The web app's own record, on a host that serves the app: none yet, and every write is taken.
    (c) =>
      c.url.includes("/zones/zid/dns_records")
        ? { body: { success: true, result: [] } }
        : undefined,
  ]);
  const store = fakeSecretStore({ ...TEST_SECRETS });
  return {
    storeCalls: store.calls,
    env: { REPLICATOR_STATE_TOKEN: "state-x" },
    infraRun: store.run,
    fetch: ff.fetch,
    ssh: {
      run: async (_t, script) =>
        script === TAILSCALE_PROBE ? "Running\tdev-host\n" : "",
      waitReady: async () => {},
    },
    automation: { open: async () => handle },
    ...(opts.tailnet ? { tailscale: runningTailnet } : {}),
    probeTcp: async () => false,
    exposureSettle: { attempts: 1, delayMs: 1 },
    keygen: async () => {
      throw new Error(
        "fakeDeps: keygen must not be reached (the fake stack config holds a keypair)",
      );
    },
    log: () => {},
    now: () => new Date("2026-09-16T00:00:00Z"),
    root: path.join(REPO_ROOT, ".hq"),
    engineRoot: REPO_ROOT,
  };
}
