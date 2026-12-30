import { expect } from "@jest/globals";
import type {
  Automation,
  HostEngineDeps,
  OpenStackArgs,
  StackHandle,
} from "../../src/host/engine.js";
import { NO_MACHINE_ADDRESS } from "../../src/providers/machine/exec.js";
import type { SshRunner, SshTarget } from "../../src/transport/ssh.js";
import { fakeFetch } from "./fake-fetch.js";
import { fakeSecretStore } from "./fake-infra.js";
import { REPO_ROOT } from "./specs.js";

/** The engine's seams, as `host-engine.test.ts` fakes them, with a stack that holds the program's address. */
export function handedOverEngine(
  w: { machines: () => number; secrets: Record<string, string> },
  o: { previewFails?: boolean } = {},
) {
  const ops: string[] = [];
  const logs: string[] = [];
  const opened: OpenStackArgs[] = [];
  const sshScripts: { target: SshTarget; script: string }[] = [];
  const esc: Record<string, string> = { ...w.secrets };
  const store = fakeSecretStore(esc);
  let held = false;
  const automation: Automation = {
    open: async (args) => {
      opened.push(args);
      ops.push("open");
      const machine = (args.entry.input as { machine?: { address: string } })
        .machine;
      const address = machine?.address ?? NO_MACHINE_ADDRESS;
      const handle: StackHandle = {
        preview: async () => {
          ops.push("preview");
          if (o.previewFails) throw new Error("the preview was refused");
          return {
            steps: [["update", "exec:index/host:Host", "urn:x"]],
            summary: {},
          };
        },
        up: async () => {
          ops.push("up");
          held = true;
          return { serverIp: address };
        },
        destroy: async (o) => {
          ops.push(o?.previewOnly ? "destroy:preview" : "destroy");
          // The machine is still there when the stack goes: the program removes it afterwards.
          expect(w.machines() > 0 || !held).toBe(true);
          return { steps: [["delete", "x:index/y:Y", "urn:x"]] };
        },
        outputs: async () => ({ serverIp: "stale-address-from-state" }),
        export: async () => ({ resources: [] }),
      };
      return handle;
    },
  };
  const ssh: SshRunner = {
    run: async (target, script) => {
      sshScripts.push({ target, script });
      ops.push("ssh:run");
      return "";
    },
    waitReady: async () => {
      ops.push("ssh:wait");
    },
  };
  const deps: HostEngineDeps = {
    env: { REPLICATOR_STATE_TOKEN: "state-x" },
    infra: store.io,
    fetch: fakeFetch([]).fetch,
    ssh,
    automation,
    keygen: async () => {
      throw new Error("the key is already stored");
    },
    probeTcp: async () => false,
    tailnetWait: { attempts: 1, delayMs: 1 },
    exposureSettle: { attempts: 1, delayMs: 1 },
    destroyRetry: { attempts: 1, delayMs: 1 },
    log: (l) => logs.push(l),
    now: () => new Date("2026-12-18T00:00:00Z"),
    root: REPO_ROOT,
  };
  return { deps, ops, logs, opened, sshScripts, esc };
}
