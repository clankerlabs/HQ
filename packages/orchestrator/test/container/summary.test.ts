import { planPod, type PodPlan } from "../../src/plan.js";
import {
  renderPodOnboarding,
  renderSelection,
  renderSshConfig,
  sshLines,
  switchLines,
  type PodSummaryMember,
} from "../../src/container/summary.js";
import type {
  PodVerifyResult,
  SelectVerifyResult,
} from "../../src/container/verify.js";
import {
  acmeHost,
  memberFile,
  podRead,
  type PodEntry,
} from "../helpers/pod-read.js";
import { defaultPodEntries } from "./helpers.js";

/**
 * The pod's onboarding card (job summary + stdout
 * only) — what it prints and in what shape: the port table, the
 * `~/.ssh/config` block, the access lines (front door, one `ssh -p` per member, mosh only
 * when a member ships it, an `scp` into the selected clone), the
 * selection and the two ways to switch, and — after a v1 → pod upgrade —
 * the old volumes as "safe to remove". `renderSelection` is the card after
 * a switch.
 */
function podFor(
  entries: PodEntry[] = defaultPodEntries(),
  opts: { default?: string; user?: string } = {},
): { pod: PodPlan; members: PodSummaryMember[] } {
  const read = podRead(entries, {
    pod: { default: opts.default ?? "acme/other" },
  });
  const pod = planPod(read, opts.user ?? "alice", acmeHost());
  const members = pod.members.map((m) => {
    const r = read.repos.find((x) => x.slug === m.slug)!;
    if (r.devcontainer.status !== "resolved") throw new Error(m.slug);
    return { plan: m, manifest: r.devcontainer.manifest };
  });
  return { pod, members };
}

const verified = (pod: PodPlan, warnings: string[] = []): PodVerifyResult => {
  const sel = pod.members.find((m) => m.slug === pod.selected)!;
  return {
    traefikCode: "200",
    publicStatus: 200,
    warnings,
    selected: pod.selected,
    apexTarget: `http://${pod.net}:${sel.ports[0]}`,
    frontDoor: sel.sshPort,
    members: pod.members.map((m) => ({
      slug: m.slug,
      service: m.service,
      container: m.container,
      sshPort: m.sshPort,
      listening: true,
      netns: "joined" as const,
    })),
  };
};

describe("renderSshConfig — the `~/.ssh/config` block", () => {
  it("one Host for the device (the selected member's user) and one alias per member on its own port, each pinning the pod's host key and forwarding no agent", () => {
    const { pod, members } = podFor();
    const cfg = renderSshConfig(pod, members);
    const stanzas = cfg
      .trimEnd()
      .split("\n\n")
      .map((b) => b.split("\n"));
    const names = stanzas.map((b) => b[0]);
    expect(names.slice(0, 3)).toEqual([
      "Host dev-alice",
      "Host dev-alice-hello",
      "Host dev-alice-other",
    ]);
    for (const b of stanzas) {
      expect(b).toContain("  HostKeyAlias dev-alice");
      expect(b).toContain("  ForwardAgent no");
    }
    expect(stanzas[1]).toEqual(
      expect.arrayContaining(["  Port 2201", "  User developer"]),
    );
    expect(stanzas[2]).toEqual(
      expect.arrayContaining(["  Port 2202", "  User developer"]),
    );
    expect(stanzas[0]).not.toContain("  Port 2201");
  });

  it("a member that declares ports gets a `-fwd` alias: one LocalForward per port to 127.0.0.1, a failed forward ends it, and no shell", () => {
    const { pod, members } = podFor();
    const cfg = renderSshConfig(pod, members);
    for (const m of members) {
      const block = cfg
        .split("\n\n")
        .find((b) => b.startsWith(`Host dev-alice-${m.plan.service}-fwd`));
      if (m.manifest.ports.length === 0) {
        expect(block).toBeUndefined();
        continue;
      }
      expect(block).toBeDefined();
      const lines = block!.split("\n");
      expect(lines).toContain(`  Port ${m.plan.sshPort}`);
      for (const p of m.manifest.ports)
        expect(lines).toContain(`  LocalForward ${p.port} 127.0.0.1:${p.port}`);
      expect(lines).toContain("  ExitOnForwardFailure yes");
      expect(lines).toContain("  SessionType none");
    }
    expect(members.some((m) => m.manifest.ports.length > 0)).toBe(true);
    expect(cfg).toContain("-fwd");
  });
});

describe("sshLines — the access list", () => {
  it("front door, one `ssh -p` per member, an scp into the selected clone; no mosh line unless a member ships it", () => {
    const { pod, members } = podFor();
    const selected = members.find((m) => m.plan.slug === pod.selected)!;
    const lines = sshLines(pod, members, selected);
    expect(lines.map((l) => l.replace(/\s+#.*$/, ""))).toEqual([
      "ssh developer@dev-alice",
      "ssh -p 2201 developer@dev-alice",
      "ssh -p 2202 developer@dev-alice",
      "scp -P 2202 <file> dev-alice:~/other/",
    ]);
    expect(lines[0]).toContain("# :22 → the selected repo (other) → its tmux");
    expect(lines[1]).toContain("# hello, whatever is selected");
    expect(lines.join("\n")).not.toContain("mosh");
  });

  it("with the `mosh` Feature on any member: the mosh line names the selected member and the per-port form", () => {
    const entries = defaultPodEntries();
    entries[0] = {
      ...entries[0]!,
      text: memberFile(3000, "web", {
        features: { "ghcr.io/acme/features/mosh:1": {} },
      }),
    };
    const { pod, members } = podFor(entries);
    const selected = members.find((m) => m.plan.slug === pod.selected)!;
    const lines = sshLines(pod, members, selected);
    expect(lines.find((l) => l.startsWith("mosh "))).toMatch(
      /^mosh developer@dev-alice\s+# selected; mosh --ssh='ssh -p 2202' … for a specific one$/,
    );
  });
});

describe("renderPodOnboarding — the pod's host key", () => {
  const KEY =
    "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIJc6Aw+sInsvICEkkh5VtRq/Pqz85/WMpioFvoFu7T9O";
  it("prints a known_hosts line and its fingerprint when the pod's key is known, so a person pins it before the first connect", () => {
    const { pod, members } = podFor();
    const card = renderPodOnboarding({
      pod,
      members,
      verify: { ...verified(pod), hostKey: KEY },
    });
    expect(card).toContain(
      "`SHA256:IHjGNzePh5NpYMF5nAiEqBMseqObYRSJxV6nrqmRy38`",
    );
    expect(card).toContain(
      "Add it to `~/.ssh/known_hosts` before you first connect",
    );
    expect(card).toContain(`\n\`\`\`\ndev-alice ${KEY}\n\`\`\`\n`);
    // Nothing printed when the key could not be read.
    expect(
      renderPodOnboarding({ pod, members, verify: verified(pod) }),
    ).not.toContain("known_hosts");
  });
});

describe("renderPodOnboarding — the card", () => {
  it("prints the port table, the ssh block, the config block, the selection, the switch lines for every OTHER member, and no upgrade section", () => {
    const { pod, members } = podFor();
    const card = renderPodOnboarding({
      pod,
      members,
      verify: verified(pod),
    });
    expect(card.startsWith("## Dev pod ready\n")).toBe(true);
    expect(card).toContain("**Developer:** alice");
    expect(card).toContain(
      "**Web preview:** https://dev-alice.acme.example → acme/other (selected)",
    );
    expect(card).toContain(
      "**Tailnet device:** `dev-alice` (one for every repo)",
    );
    // The port table: every member with its port, its preview, the selection mark; the workspace row.
    expect(card).toContain(
      "| Repo | Service | ssh | Preview when selected | Selected |",
    );
    expect(card).toContain(
      "| acme/hello | `hello` | `ssh -p 2201 developer@dev-alice` | https://dev-alice.acme.example |  |",
    );
    expect(card).toContain(
      "| acme/other | `other` | `ssh -p 2202 developer@dev-alice` | https://dev-alice.acme.example, https://docs-dev-alice.acme.example | **yes** |",
    );
    expect(card).toContain(
      "| acme/notes | workspace | — | `/workspace/notes` in every member | |",
    );
    // The ssh block is `sshLines` verbatim, then the config block verbatim.
    const selected = members.find((m) => m.plan.slug === pod.selected)!;
    expect(card).toContain(
      `### SSH access\n\n\`\`\`bash\n${sshLines(pod, members, selected).join("\n")}\n\`\`\``,
    );
    expect(card).toContain(
      `Add to \`~/.ssh/config\`:\n\n\`\`\`\n${renderSshConfig(pod, members)}\`\`\``,
    );
    // Each member's key source, by service.
    expect(card).toContain(
      "hello: https://github.com/alice.keys; other: https://github.com/alice.keys",
    );
    // The selection and the two switch lines — for the member that is NOT selected only.
    expect(card).toContain(
      "`dev-alice.acme.example` and `:22` reach **acme/other**. Every member keeps running; a switch moves only the route:",
    );
    const hello = pod.members.find((m) => m.slug === "acme/hello")!;
    expect(card).toContain(
      `\`\`\`bash\n${switchLines(pod, hello).join("\n")}\n\`\`\``,
    );
    expect(switchLines(pod, hello)).toEqual([
      "factory select hello        # from inside any member of the pod",
      "gh workflow run orchestrator-pod.yml -f action=select -f entry=acme/hello   # from the workflow",
    ]);
    expect(card).not.toContain("factory select other ");
    expect(card).toContain("tmux attach -t dev");
    expect(card).not.toContain("### Warnings");
    expect(card).not.toContain("Mosh");
  });

  it("a one-member pod still prints a switch line (to itself) and says the member keeps running; mosh gets its note", () => {
    const entries = [
      {
        slug: "acme/solo",
        text: memberFile(3000, "web", {
          features: { "ghcr.io/acme/features/mosh:1": {} },
        }),
        sha: "9".repeat(40),
      },
    ];
    const { pod, members } = podFor(entries, { default: "acme/solo" });
    const card = renderPodOnboarding({ pod, members, verify: verified(pod) });
    expect(card).toContain(
      "The member keeps running; a switch moves only the route:",
    );
    expect(card).toContain("factory select solo ");
    expect(card).toContain("Mosh (recommended for mobile)");
    expect(card).toContain("mosh developer@dev-alice");
  });
});

describe("renderSelection — the card after a switch", () => {
  it("names what the apex and :22 now reach, the probe result, and the switch lines back to every other member", () => {
    const { pod, members } = podFor();
    const hello = members.find((m) => m.plan.slug === "acme/hello")!;
    const verify: SelectVerifyResult = {
      traefikCode: "200",
      apexTarget: "http://dev-alice-net-1:3000",
      frontDoor: 2201,
      publicStatus: 200,
      warnings: [],
    };
    const card = renderSelection({ pod, member: hello, verify });
    expect(card).toContain("## Dev pod switched — alice");
    expect(card).toContain("| **Selected** | acme/hello (`hello`) |");
    expect(card).toContain(
      "| **Preview** | https://dev-alice.acme.example/healthz → HTTP 200 |",
    );
    expect(card).toContain(
      "| **ssh** | `ssh developer@dev-alice` → :2201 (`hello`) |",
    );
    expect(card).toContain("factory select other ");
    expect(card).toContain("-f entry=acme/other");
    expect(card).not.toContain("-f entry=acme/hello");
  });
});
