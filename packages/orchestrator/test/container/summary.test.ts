import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { planPod, type PodPlan } from "../../src/plan/plan.ts";
import {
  renderPodOnboarding,
  renderSelection,
  renderSshConfig,
  sshLines,
  switchLines,
  type PodSummaryMember,
} from "../../src/container/summary.ts";
import type { PodVerifyResult } from "../../src/container/verify-result.ts";
import type { SelectVerifyResult } from "../../src/container/verify.ts";
import {
  acmeHost,
  memberFile,
  podRead,
  type PodEntry,
} from "../helpers/pod-read.ts";
import { defaultPodEntries } from "./helpers.ts";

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
    assert.deepEqual(names.slice(0, 3), [
      "Host dev-alice",
      "Host dev-alice-hello",
      "Host dev-alice-other",
    ]);
    for (const b of stanzas) {
      assert.ok(b.includes("  HostKeyAlias dev-alice"));
      assert.ok(b.includes("  ForwardAgent no"));
    }
    assert.deepEqual(
      ["  Port 2201", "  User developer"].filter(
        (x) => !stanzas[1]!.includes(x),
      ),
      [],
    );
    assert.deepEqual(
      ["  Port 2202", "  User developer"].filter(
        (x) => !stanzas[2]!.includes(x),
      ),
      [],
    );
    assert.ok(!stanzas[0]?.includes("  Port 2201"));
  });

  it("a member that declares ports gets a `-fwd` alias: one LocalForward per port to 127.0.0.1, a failed forward ends it, and no shell", () => {
    const { pod, members } = podFor();
    const cfg = renderSshConfig(pod, members);
    for (const m of members) {
      const block = cfg
        .split("\n\n")
        .find((b) => b.startsWith(`Host dev-alice-${m.plan.service}-fwd`));
      if (m.manifest.ports.length === 0) {
        assert.equal(block, undefined);
        continue;
      }
      assert.notEqual(block, undefined);
      const lines = block!.split("\n");
      assert.ok(lines.includes(`  Port ${m.plan.sshPort}`));
      for (const p of m.manifest.ports)
        assert.ok(
          lines.includes(`  LocalForward ${p.port} 127.0.0.1:${p.port}`),
        );
      assert.ok(lines.includes("  ExitOnForwardFailure yes"));
      assert.ok(lines.includes("  SessionType none"));
    }
    assert.equal(
      members.some((m) => m.manifest.ports.length > 0),
      true,
    );
    assert.ok(cfg.includes("-fwd"), cfg);
  });
});

describe("sshLines — the access list", () => {
  it("front door, one `ssh -p` per member, an scp into the selected clone; no mosh line unless a member ships it", () => {
    const { pod, members } = podFor();
    const selected = members.find((m) => m.plan.slug === pod.selected)!;
    const lines = sshLines(pod, members, selected);
    assert.deepEqual(
      lines.map((l) => l.replace(/\s+#.*$/, "")),
      [
        "ssh developer@dev-alice",
        "ssh -p 2201 developer@dev-alice",
        "ssh -p 2202 developer@dev-alice",
        "scp -P 2202 <file> dev-alice:~/other/",
      ],
    );
    assert.ok(
      lines[0]?.includes("# :22 → the selected repo (other) → its tmux"),
    );
    assert.ok(lines[1]?.includes("# hello, whatever is selected"));
    assert.ok(!lines.join("\n").includes("mosh"));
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
    assert.match(
      lines.find((l) => l.startsWith("mosh "))!,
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
    assert.ok(
      card.includes("`SHA256:IHjGNzePh5NpYMF5nAiEqBMseqObYRSJxV6nrqmRy38`"),
      card,
    );
    assert.ok(
      card.includes("Add it to `~/.ssh/known_hosts` before you first connect"),
      card,
    );
    assert.ok(card.includes(`\n\`\`\`\ndev-alice ${KEY}\n\`\`\`\n`), card);
    // Nothing printed when the key could not be read.
    assert.ok(
      !renderPodOnboarding({ pod, members, verify: verified(pod) }).includes(
        "known_hosts",
      ),
    );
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
    assert.equal(card.startsWith("## Dev pod ready\n"), true);
    assert.ok(card.includes("**Developer:** alice"), card);
    assert.ok(
      card.includes(
        "**Web preview:** https://dev-alice.acme.example → acme/other (selected)",
      ),
      card,
    );
    assert.ok(
      card.includes("**Tailnet device:** `dev-alice` (one for every repo)"),
      card,
    );
    // The port table: every member with its port, its preview, the selection mark; the workspace row.
    assert.ok(
      card.includes(
        "| Repo | Service | ssh | Preview when selected | Selected |",
      ),
      card,
    );
    assert.ok(
      card.includes(
        "| acme/hello | `hello` | `ssh -p 2201 developer@dev-alice` | https://dev-alice.acme.example |  |",
      ),
      card,
    );
    assert.ok(
      card.includes(
        "| acme/other | `other` | `ssh -p 2202 developer@dev-alice` | https://dev-alice.acme.example, https://docs-dev-alice.acme.example | **yes** |",
      ),
      card,
    );
    assert.ok(
      card.includes(
        "| acme/notes | workspace | — | `/workspace/notes` in every member | |",
      ),
      card,
    );
    // The ssh block is `sshLines` verbatim, then the config block verbatim.
    const selected = members.find((m) => m.plan.slug === pod.selected)!;
    assert.ok(
      card.includes(
        `### SSH access\n\n\`\`\`bash\n${sshLines(pod, members, selected).join("\n")}\n\`\`\``,
      ),
      card,
    );
    assert.ok(
      card.includes(
        `Add to \`~/.ssh/config\`:\n\n\`\`\`\n${renderSshConfig(pod, members)}\`\`\``,
      ),
      card,
    );
    // Each member's key source, by service.
    assert.ok(
      card.includes(
        "hello: https://github.com/alice.keys; other: https://github.com/alice.keys",
      ),
      card,
    );
    // The selection and the two switch lines — for the member that is NOT selected only.
    assert.ok(
      card.includes(
        "`dev-alice.acme.example` and `:22` reach **acme/other**. Every member keeps running; a switch moves only the route:",
      ),
      card,
    );
    const hello = pod.members.find((m) => m.slug === "acme/hello")!;
    assert.ok(
      card.includes(
        `\`\`\`bash\n${switchLines(pod, hello).join("\n")}\n\`\`\``,
      ),
      card,
    );
    assert.deepEqual(switchLines(pod, hello), [
      "factory select hello        # from inside any member of the pod",
      "gh workflow run orchestrator-pod.yml -f action=select -f entry=acme/hello   # from the workflow",
    ]);
    assert.ok(!card.includes("factory select other "), card);
    assert.ok(card.includes("tmux attach -t dev"), card);
    assert.ok(!card.includes("### Warnings"), card);
    assert.ok(!card.includes("Mosh"), card);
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
    assert.ok(
      card.includes("The member keeps running; a switch moves only the route:"),
      card,
    );
    assert.ok(card.includes("factory select solo "), card);
    assert.ok(card.includes("Mosh (recommended for mobile)"), card);
    assert.ok(card.includes("mosh developer@dev-alice"), card);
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
    assert.ok(card.includes("## Dev pod switched — alice"), card);
    assert.ok(card.includes("| **Selected** | acme/hello (`hello`) |"), card);
    assert.ok(
      card.includes(
        "| **Preview** | https://dev-alice.acme.example/healthz → HTTP 200 |",
      ),
      card,
    );
    assert.ok(
      card.includes(
        "| **ssh** | `ssh developer@dev-alice` → :2201 (`hello`) |",
      ),
      card,
    );
    assert.ok(card.includes("factory select other "), card);
    assert.ok(card.includes("-f entry=acme/other"), card);
    assert.ok(!card.includes("-f entry=acme/hello"), card);
  });
});
