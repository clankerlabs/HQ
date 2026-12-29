import { describe, it, expect } from "@jest/globals";
import { podInputFromRead } from "../../src/container/input.js";
import { isPodInput, type PodInput } from "../../src/container/lifecycle.js";
import { reachFor, shellArgv, shellTarget } from "../../src/container/shell.js";
import {
  renderPodOnboarding,
  renderPodSyncSummary,
} from "../../src/container/summary.js";
import type { PodVerifyResult } from "../../src/container/verify.js";
import { HostSpecSchema, type HostSpec } from "../../src/schema/host.js";
import { acmeHost, podRead } from "../helpers/pod-read.js";
import { defaultPodEntries } from "./helpers.js";

/**
 * A pod on a host that is this machine (`transport.provider: local`): the owner opens a member with
 * `docker exec` (`container shell`), and every card names that, the loopback origins and no ssh.
 * Any other host keeps its tailnet ssh and its https names.
 */
const thisMachine = (runAs?: "root"): HostSpec =>
  HostSpecSchema.parse({
    id: "local",
    namePrefix: "local",
    machine: { provider: "existing" },
    runtime: "compose",
    transport: {
      provider: "local",
      local: { port: 8080, ...(runAs ? { runAs } : {}) },
    },
    ingress: { provider: "none" },
    access: { provider: "none" },
    dns: { provider: "manual", zones: ["localhost"] },
    secrets: { provider: "orchestrator" },
    state: { provider: "orchestrator", orchestrator: { backend: "file" } },
  });

function podOn(host: HostSpec, entry?: string): PodInput {
  const read = podRead(defaultPodEntries(), {
    pod: { default: "acme/other", limits: { memory: "3g", cpus: 2 } },
    host,
  });
  const loaded = podInputFromRead(read, {
    user: "alice",
    fleetPath: "/work/home/.hq/factory.yml",
    entry,
  });
  if (!loaded.ok || !isPodInput(loaded.input))
    throw new Error(loaded.ok ? "not a pod" : loaded.errors.join("; "));
  return loaded.input;
}

describe("container shell", () => {
  it("opens the selected member, or the one --entry names, as the repo's user in its clone", () => {
    const input = podOn(thisMachine());
    const selected = shellTarget(input);
    expect(selected.label).toBe("acme/other");
    expect(selected.container).toBe(
      input.members.find((m) => m.plan.slug === "acme/other")!.plan.container,
    );
    const hello = shellTarget(input, "acme/hello");
    expect(hello.label).toBe("acme/hello");
    expect(() => shellTarget(input, "acme/nope")).toThrow(
      /not a container member.*acme\/hello/,
    );
  });

  it("is docker exec, through sudo only when the host runs as root and this process does not", () => {
    const input = podOn(thisMachine());
    const t = shellTarget(input);
    expect(shellArgv(thisMachine(), t, { tty: true, uid: 1000 })).toEqual([
      "docker",
      "exec",
      "-it",
      "--user",
      t.user,
      "--workdir",
      t.dir,
      t.container,
      "bash",
      "-l",
    ]);
    expect(
      shellArgv(thisMachine("root"), t, {
        tty: false,
        uid: 1000,
        command: ["git", "status"],
      }),
    ).toEqual([
      "sudo",
      "-n",
      "docker",
      "exec",
      "-i",
      "--user",
      t.user,
      "--workdir",
      t.dir,
      t.container,
      "git",
      "status",
    ]);
    expect(shellArgv(thisMachine("root"), t, { tty: true, uid: 0 })[0]).toBe(
      "docker",
    );
  });

  it("is refused on a host reached over ssh", () => {
    const input = podOn(acmeHost());
    expect(() =>
      shellArgv(acmeHost(), shellTarget(input), { tty: true }),
    ).toThrow(/reached over ssh/);
  });
});

describe("the cards of a pod on this machine", () => {
  const verified = (input: PodInput): PodVerifyResult => {
    const sel = input.pod.members.find((m) => m.slug === input.pod.selected)!;
    return {
      traefikCode: "200",
      publicStatus: 200,
      warnings: [],
      selected: input.pod.selected,
      apexTarget: `http://${input.pod.net}:${sel.ports[0]}`,
      frontDoor: sel.sshPort,
      members: input.pod.members.map((m) => ({
        slug: m.slug,
        service: m.service,
        container: m.container,
        sshPort: m.sshPort,
      })),
    } as unknown as PodVerifyResult;
  };
  const members = (input: PodInput) =>
    input.members.map((m) => ({ plan: m.plan, manifest: m.manifest }));

  it("names the loopback origins and container shell, and no tailnet or ssh", () => {
    const input = podOn(thisMachine());
    const card = renderPodOnboarding({
      pod: input.pod,
      members: members(input),
      verify: verified(input),
      reach: reachFor(input, "/work/home"),
    });
    expect(card).toContain(
      `**Web preview:** http://${input.pod.apex}:8080 → acme/other (selected)`,
    );
    expect(card).toContain(
      "pnpm hq container shell --host local --user alice --repo .hq/factory.yml --entry acme/hello",
    );
    expect(card).not.toMatch(/ssh |Tailnet|tailnet device|https:\/\//);
    const sync = renderPodSyncSummary({
      pod: input.pod,
      members: members(input).map((m) => ({ ...m, branch: "main" })),
      reach: reachFor(input, "/elsewhere"),
    });
    expect(sync).toContain(
      "--repo /work/home/.hq/factory.yml --entry acme/other",
    );
    expect(sync).not.toContain("ssh -p");
  });

  it("keeps ssh and https on a server", () => {
    const input = podOn(acmeHost());
    const card = renderPodOnboarding({
      pod: input.pod,
      members: members(input),
      verify: verified(input),
      reach: reachFor(input),
    });
    expect(card).toContain(`**Web preview:** https://${input.pod.apex}`);
    expect(card).toContain("### SSH access");
    expect(card).not.toContain("container shell");
  });
});
