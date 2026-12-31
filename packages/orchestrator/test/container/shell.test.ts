import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { podOn } from "./helpers.ts";
import { type PodInput } from "../../src/container/container-input.ts";
import { reachFor, shellArgv, shellTarget } from "../../src/container/shell.ts";
import {
  renderPodOnboarding,
  renderPodSyncSummary,
} from "../../src/container/summary.ts";
import type { PodVerifyResult } from "../../src/container/verify-result.ts";
import { HostSpecSchema, type HostSpec } from "../../src/schema/host.ts";
import { acmeHost } from "../helpers/pod-read.ts";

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
    image: { namespace: "localhost/hq" },
    dns: { provider: "manual", zones: ["localhost"] },
    secrets: { provider: "orchestrator" },
    state: { backend: "file" },
  });

describe("container shell", () => {
  it("opens the selected member, or the one --entry names, as the repo's user in its clone", () => {
    const input = podOn(thisMachine());
    const selected = shellTarget(input);
    assert.equal(selected.label, "acme/other");
    assert.equal(
      selected.container,
      input.members.find((m) => m.plan.slug === "acme/other")!.plan.container,
    );
    const hello = shellTarget(input, "acme/hello");
    assert.equal(hello.label, "acme/hello");
    assert.throws(() => shellTarget(input, "acme/nope"), {
      message: /not a container member.*acme\/hello/,
    });
  });

  it("is docker exec, through sudo only when the host runs as root and this process does not", () => {
    const input = podOn(thisMachine());
    const t = shellTarget(input);
    assert.deepEqual(shellArgv(thisMachine(), t, { tty: true, uid: 1000 }), [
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
    assert.deepEqual(
      shellArgv(thisMachine("root"), t, {
        tty: false,
        uid: 1000,
        command: ["git", "status"],
      }),
      [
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
      ],
    );
    assert.equal(
      shellArgv(thisMachine("root"), t, { tty: true, uid: 0 })[0],
      "docker",
    );
  });

  it("is refused on a host reached over ssh", () => {
    const input = podOn(acmeHost());
    assert.throws(
      () => shellArgv(acmeHost(), shellTarget(input), { tty: true }),
      { message: /reached over ssh/ },
    );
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
    assert.ok(
      card.includes(
        `**Web preview:** http://${input.pod.apex}:8080 → acme/other (selected)`,
      ),
      card,
    );
    assert.ok(
      card.includes(
        "pnpm hq container shell --host local --user alice --repo .hq/factory.yml --entry acme/hello",
      ),
      card,
    );
    assert.doesNotMatch(card, /ssh |Tailnet|tailnet device|https:\/\//);
    const sync = renderPodSyncSummary({
      pod: input.pod,
      members: members(input).map((m) => ({ ...m, branch: "main" })),
      reach: reachFor(input, "/elsewhere"),
    });
    assert.ok(
      sync.includes("--repo /work/home/.hq/factory.yml --entry acme/other"),
      sync,
    );
    assert.ok(!sync.includes("ssh -p"), sync);
  });

  it("keeps ssh and https on a server", () => {
    const input = podOn(acmeHost());
    const card = renderPodOnboarding({
      pod: input.pod,
      members: members(input),
      verify: verified(input),
      reach: reachFor(input),
    });
    assert.ok(
      card.includes(`**Web preview:** https://${input.pod.apex}`),
      card,
    );
    assert.ok(card.includes("### SSH access"), card);
    assert.ok(!card.includes("container shell"), card);
  });
});
