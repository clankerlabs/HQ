import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it, expect } from "@jest/globals";
import { podInputFromRead } from "../../src/container/input.js";
import { isPodInput, type PodInput } from "../../src/container/lifecycle.js";
import {
  kubeShellCommand,
  kubeShellTarget,
  reachFor,
  runKubeShell,
  shellArgv,
  shellTarget,
} from "../../src/container/shell.js";
import type { KubeTransport } from "../../src/transport/kube.js";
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

/**
 * A pod on a host that is a cluster (`transport.provider: kube`): the shell is an exec over the
 * cluster's API (transport/kube.ts), at the address the pod's stage gives the container, as the
 * repository's user in its clone. No `docker`, no ssh.
 */
const cluster = (): HostSpec =>
  HostSpecSchema.parse({
    id: "hq",
    namePrefix: "hq",
    machine: { provider: "existing" },
    runtime: "kubernetes",
    transport: { provider: "kube" },
    ingress: { provider: "none" },
    access: { provider: "none" },
    dns: { provider: "manual", zones: ["example.test"] },
    secrets: { provider: "orchestrator" },
    state: { provider: "orchestrator", orchestrator: { backend: "file" } },
  });

// A pod's input cannot be loaded for a cluster host until the runtime is built, so the input is read on
// a host that is this machine and handed the cluster's spec: what these cover is the transport's address.
const podOnCluster = (): PodInput => ({
  ...podOn(thisMachine()),
  spec: cluster(),
});

describe("container shell on a cluster", () => {
  it("addresses the member's container in the Pod that owns its network namespace", () => {
    const input = podOnCluster();
    const t = kubeShellTarget(input);
    expect(t.label).toBe("acme/other");
    const member = input.members.find((m) => m.plan.slug === "acme/other")!;
    expect(t.ref).toEqual({
      namespace: `hq-${input.pod.project}`,
      pod: "net-0",
      container: member.plan.service,
    });
    expect(t.user).toBe(member.manifest.repo.user);
    expect(t.dir).toBe(member.manifest.repo.path);
    expect(kubeShellTarget(input, "acme/hello").label).toBe("acme/hello");
    expect(() => kubeShellTarget(input, "acme/nope")).toThrow(
      /not a container member.*acme\/hello/,
    );
  });

  it("runs as the repository's user in the clone, with the words of a command quoted", () => {
    expect(kubeShellCommand({ user: "dev", dir: "/work/app" }, [])).toEqual([
      "runuser",
      "-l",
      "dev",
      "-c",
      "cd '/work/app' && exec 'bash' '-l'",
    ]);
    expect(
      kubeShellCommand({ user: "dev", dir: "/w" }, ["echo", "it's $HOME"]),
    ).toEqual([
      "runuser",
      "-l",
      "dev",
      "-c",
      "cd '/w' && exec 'echo' 'it'\\''s $HOME'",
    ]);
  });

  it("opens the shell through the cluster transport of the host's kubeconfig, and answers its exit code", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hq-shell-kube-"));
    try {
      const file = path.join(dir, "config");
      fs.writeFileSync(
        file,
        JSON.stringify({
          apiVersion: "v1",
          kind: "Config",
          "current-context": "c",
          clusters: [{ name: "c", cluster: { server: "https://127.0.0.1:1" } }],
          users: [{ name: "u", user: { token: "t" } }],
          contexts: [{ name: "c", context: { cluster: "c", user: "u" } }],
        }),
      );
      const calls: unknown[] = [];
      const targets: unknown[] = [];
      const fake = {
        shell: async (...args: unknown[]) => {
          calls.push(args);
          return 5;
        },
      } as unknown as KubeTransport;
      const t = kubeShellTarget(podOnCluster());
      const code = await runKubeShell(
        cluster(),
        t,
        { command: ["ls"], tty: false },
        {
          env: { KUBECONFIG: file },
          kube: (target) => {
            targets.push(target);
            return fake;
          },
        },
        {
          stdin: process.stdin,
          stdout: process.stdout,
          stderr: process.stderr,
        },
      );
      expect(code).toBe(5);
      expect(targets).toEqual([{ kubeconfig: file, allowExecPlugins: false }]);
      const [ref, command, io] = calls[0] as [
        unknown,
        string[],
        { tty: boolean },
      ];
      expect(ref).toEqual(t.ref);
      expect(command.slice(0, 3)).toEqual(["runuser", "-l", t.user]);
      expect(command[4]).toContain("exec 'ls'");
      expect(io.tty).toBe(false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
