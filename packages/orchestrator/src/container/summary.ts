import type { ResolvedManifest } from "../schema/resolved.ts";
import type { ContainerPlan, PodMemberPlan, PodPlan } from "../plan/plan.ts";
import { publicHostnames } from "./routes.ts";
import { keyFingerprint } from "../host/hostkey.ts";
import { type PodVerifyResult, type VerifyResult } from "./verify-result.ts";
import { type SelectVerifyResult } from "./verify.ts";

/**
 * The onboarding card. The runner posts NOTHING to a coordination
 * lane — a lane has one writer and the runner holds no key — so this text
 * goes to the job summary (`GITHUB_STEP_SUMMARY`) and stdout ONLY. The
 * commands it names are the orchestrator's own.
 */
/**
 * How a person reaches what a card names. `origin` is the host's rule for a name (`webOrigin`:
 * `https://<name>`, or `http://<name>[:port]` on a host that is this machine). `shell`, set only on
 * a host that is this machine, is the command that opens a member: there is no tailnet and no ssh.
 */
export interface Reach {
  origin: (hostname: string) => string;
  shell?: ((entry: string) => string) | undefined;
}

const OVER_TLS: Reach = { origin: (h) => `https://${h}` };

export function renderOnboarding(c: {
  manifest: ResolvedManifest;
  plan: ContainerPlan;
  verify: VerifyResult;
  reach?: Reach | undefined;
}): string {
  const { manifest, plan } = c;
  const reach = c.reach ?? OVER_TLS;
  const lines: string[] = [];
  lines.push("## Dev environment ready");
  lines.push("");
  lines.push(`**Developer:** ${plan.user}`);
  lines.push(`**Web preview:** ${reach.origin(plan.hostname)}`);
  const extra = plan.routes.filter((r) => r.kind === "subdomain" && r.public);
  for (const r of extra)
    lines.push(`**${r.name}:** ${reach.origin(r.hostname)}`);
  lines.push("");
  if (reach.shell) {
    lines.push(
      "### Shell",
      "",
      "```bash",
      reach.shell(manifest.repo.name),
      "```",
      "",
    );
  } else if (plan.tailscaleHostname) {
    lines.push("### SSH access");
    lines.push("");
    lines.push("```bash");
    lines.push(`ssh ${manifest.repo.user}@${plan.tailscaleHostname}`);
    lines.push("```");
    lines.push("");
    lines.push(
      `> \`${plan.tailscaleHostname}\` is the container's Tailscale MagicDNS name — you must be on the tailnet to connect; the full \`*.ts.net\` name also works. Keys come from ${keySourceText(manifest, plan.user)}.`,
    );
    lines.push("");
    if (manifest.features.mosh) {
      lines.push("### Mosh (recommended for mobile)");
      lines.push("");
      lines.push(
        `In Termius, open the host → **Protocol → Mosh**. Same hostname: \`${plan.tailscaleHostname}\`. Mosh stays connected through backgrounding and network switches.`,
      );
      lines.push("");
    }
  }
  lines.push("### Inside the environment");
  lines.push("");
  lines.push("Services auto-start on boot. To (re)start them manually:");
  lines.push("```bash");
  lines.push(
    `factory-start        # every Procfile entry (${manifest.services.procfile}) as a tmux window`,
  );
  lines.push(
    `factory-sync         # fast-forward ${manifest.sync.branch ?? manifest.repo.defaultBranch}, run hooks.sync, restart ${manifest.sync.restart.length ? manifest.sync.restart.join(", ") : "nothing"}`,
  );
  lines.push(`tmux attach -t ${manifest.services.tmuxSession}`);
  lines.push("```");
  if (plan.coordination) {
    lines.push("");
    const chat = manifest.agents.chat.harnesses;
    lines.push(
      `Coordination: \`factory-gateway pod status\` (workspace \`${plan.coordination.space}\`, agent \`${plan.coordination.actorLabel}\`); ${
        chat.length > 1
          ? `the app's chat answers with ${chat.length} coding agents (${chat.join(", ")}), each through \`hq agent run\` in a window of its own (\`chat\` for Claude Code, \`chat-<agent>\` for the others).`
          : `the app's chat answers through \`hq agent run\` in the \`${chat[0] === "claude" ? "chat" : `chat-${chat[0]}`}\` window.`
      }`,
    );
  }
  if (c.verify.warnings.length) {
    lines.push("");
    lines.push("### Warnings");
    lines.push("");
    for (const w of c.verify.warnings) lines.push(`- ${w}`);
  }
  return `${lines.join("\n")}\n`;
}

function keySourceText(manifest: ResolvedManifest, user: string): string {
  switch (manifest.access.ssh.keySource) {
    case "github-keys":
      return `https://github.com/${user}.keys`;
    case "sshid":
      return `sshid.io (@${manifest.access.ssh.users?.[user]?.sshid ?? user})`;
    case "list":
      return "the static list in `access.ssh.users`";
  }
}

export function renderSyncSummary(c: {
  manifest: ResolvedManifest;
  plan: ContainerPlan;
  branch: string;
}): string {
  const { manifest, plan } = c;
  return [
    `## Dev sync — ${plan.user}`,
    "",
    "| | |",
    "|---|---|",
    `| **Developer** | ${plan.user} |`,
    `| **Branch synced** | ${c.branch} |`,
    `| **Preview** | https://${plan.hostname} |`,
    "",
    ...(plan.tailscaleHostname
      ? [
          "```bash",
          `ssh ${manifest.repo.user}@${plan.tailscaleHostname}`,
          `cd ${manifest.repo.path} && git status`,
          "```",
        ]
      : []),
    "",
  ].join("\n");
}

export function renderTeardownSummary(c: {
  plan: ContainerPlan;
  volumesRemoved: boolean;
}): string {
  return [
    `## Dev environment ${c.volumesRemoved ? "purged" : "torn down"}`,
    "",
    `**Developer:** ${c.plan.user}`,
    "",
    c.volumesRemoved
      ? "Volumes removed: the database, the clone and the SSH keys are gone."
      : "Volumes kept (teardown.preserveVolumes): the database and the clone survive; **provision** re-attaches them.",
    "",
    "To re-create: run **container provision**.",
    "",
  ].join("\n");
}

// ── the pod ────────────────────────────────────────────────────

export interface PodSummaryMember {
  plan: PodMemberPlan;
  manifest: ResolvedManifest;
  /** An isolated member's sshd address on the pod's egress network (`pod.isolated`); a placeholder is printed while it is unknown. */
  address?: string | undefined;
}

/** Where an isolated member's address is printed when the run does not know it. */
const ISOLATED_ADDRESS_PLACEHOLDER = "<its address>";

/** The member the jump goes through: the selected one, else the first of the shared namespace. */
function jumpMember(
  pod: PodPlan,
  members: readonly PodSummaryMember[],
): PodSummaryMember | undefined {
  return (
    members.find((m) => m.plan.slug === pod.selected) ??
    members.find((m) => m.plan.netns === "shared")
  );
}

/**
 * The `~/.ssh/config` block the card prints: the pod's
 * one device for the selected member, and one alias per member on its own
 * port — every path a plain `ssh`, so scp, mosh and VS Code Remote work
 * unchanged.
 */
export function renderSshConfig(
  pod: PodPlan,
  members: readonly PodSummaryMember[],
): string {
  // Every stanza pins the pod's one host key by the name the `known_hosts`
  // line below carries (so a `localhost` forward cannot be mistaken for it)
  // and forwards no agent: a key held by the person's own agent is never
  // offered to a machine that could use it.
  const safe = [`  HostKeyAlias ${pod.tailscaleHostname}`, "  ForwardAgent no"];
  const lines: string[] = [
    `Host ${pod.tailscaleHostname}`,
    `  HostName ${pod.tailscaleHostname}`,
    `  User ${members.find((m) => m.plan.slug === pod.selected)?.manifest.repo.user ?? members[0]?.manifest.repo.user ?? "developer"}`,
    ...safe,
  ];
  const jump = jumpMember(pod, members);
  // A member of its own network namespace is reached THROUGH the pod: the
  // jump host is a shared member's sshd on the pod's one device, and the
  // member itself answers at its address on the pod's private network.
  const where = (m: PodSummaryMember): string[] =>
    m.plan.netns === "isolated" && jump
      ? [
          `  HostName ${m.address ?? ISOLATED_ADDRESS_PLACEHOLDER}`,
          `  Port ${m.plan.sshPort}`,
          `  ProxyJump ${pod.tailscaleHostname}-${jump.plan.service}`,
        ]
      : [`  HostName ${pod.tailscaleHostname}`, `  Port ${m.plan.sshPort}`];
  for (const m of members) {
    lines.push(
      "",
      `Host ${pod.tailscaleHostname}-${m.plan.service}`,
      ...where(m),
      `  User ${m.manifest.repo.user}`,
      ...safe,
    );
  }
  // One more alias per member that declares ports: `ssh -N <alias>` opens
  // each of them on this machine's own localhost, which is a secure context
  // (a service worker, a clipboard, a camera need one) and publishes nothing.
  for (const m of members) {
    if (m.manifest.ports.length === 0) continue;
    lines.push(
      "",
      `Host ${pod.tailscaleHostname}-${m.plan.service}-fwd`,
      ...where(m),
      `  User ${m.manifest.repo.user}`,
      ...safe,
      ...m.manifest.ports.map(
        (p) => `  LocalForward ${p.port} 127.0.0.1:${p.port}`,
      ),
      "  ExitOnForwardFailure yes",
      "  SessionType none",
    );
  }
  return `${lines.join("\n")}\n`;
}

/**
 * The access lines of the card, the "SSH access" list: the
 * front door, one `ssh -p` per member, mosh (only when a member ships it),
 * and an `scp` into the selected member's clone — every one a plain port on
 * the pod's one device.
 */
export function sshLines(
  pod: PodPlan,
  members: readonly PodSummaryMember[],
  selected: PodSummaryMember,
): string[] {
  const host = pod.tailscaleHostname;
  const at = (m: PodSummaryMember) => `${m.manifest.repo.user}@${host}`;
  const col = (cmd: string) => cmd.padEnd(44);
  const lines = [
    `${col(`ssh ${at(selected)}`)}# :22 → the selected repo (${selected.plan.service}) → its tmux`,
    ...members.map((m) =>
      m.plan.netns === "isolated"
        ? `${col(isolatedSsh(pod, members, m))}# ${m.plan.service}, in its own network namespace (through the pod)`
        : `${col(`ssh -p ${m.plan.sshPort} ${at(m)}`)}# ${m.plan.service}, whatever is selected`,
    ),
  ];
  if (members.some((m) => m.manifest.features.mosh))
    lines.push(
      `${col(`mosh ${at(selected)}`)}# selected; mosh --ssh='ssh -p ${selected.plan.sshPort}' … for a specific one`,
    );
  lines.push(
    `${col(`scp -P ${selected.plan.sshPort} <file> ${host}:${hqRelative(selected.manifest)}`)}# into ${selected.plan.service}'s clone`,
  );
  return lines;
}

/** `ssh -J …` for a member of its own network namespace: through a shared member's sshd, to its address on the pod's private network. */
function isolatedSsh(
  pod: PodPlan,
  members: readonly PodSummaryMember[],
  m: PodSummaryMember,
): string {
  const jump = jumpMember(pod, members);
  const via = jump
    ? `-J ${jump.manifest.repo.user}@${pod.tailscaleHostname}:${jump.plan.sshPort} `
    : "";
  return `ssh ${via}-p ${m.plan.sshPort} ${m.manifest.repo.user}@${m.address ?? ISOLATED_ADDRESS_PLACEHOLDER}`;
}

/** `/home/<user>/<repo>` → `~/<repo>/`; any other clone path verbatim (with a trailing slash). */
function hqRelative(manifest: ResolvedManifest): string {
  const home = `/home/${manifest.repo.user}/`;
  const p = manifest.repo.path;
  const rel = p.startsWith(home) ? `~/${p.slice(home.length)}` : p;
  return rel.endsWith("/") ? rel : `${rel}/`;
}

/** The two ways to switch, as the card prints them. */
export function switchLines(pod: PodPlan, member: PodMemberPlan): string[] {
  return [
    `factory select ${member.name}        # from inside any member of the pod`,
    `gh workflow run orchestrator-pod.yml -f action=select -f entry=${member.slug}   # from the workflow`,
  ];
}

function memberTable(
  pod: PodPlan,
  members: readonly PodSummaryMember[],
  reach: Reach = OVER_TLS,
): string[] {
  const way = reach.shell ? "shell" : "ssh";
  const lines = [
    `| Repo | Service | ${way} | Preview when selected | Selected |`,
    "|---|---|---|---|---|",
  ];
  for (const m of members)
    lines.push(
      `| ${m.plan.slug} | \`${m.plan.service}\` | \`${reach.shell ? reach.shell(m.plan.slug) : m.plan.netns === "isolated" ? isolatedSsh(pod, members, m) : `ssh -p ${m.plan.sshPort} ${m.manifest.repo.user}@${pod.tailscaleHostname}`}\` | ${m.plan.hostnames
        .filter((h) => publicHostnames(m.plan.plan).includes(h))
        .map((h) => reach.origin(h))
        .join(", ")} | ${m.plan.slug === pod.selected ? "**yes**" : ""} |`,
    );
  for (const w of pod.workspaces)
    lines.push(
      `| ${w.slug} | workspace | — | \`${w.path}\` in every member | |`,
    );
  return lines;
}

/**
 * The pod's onboarding card (job summary + stdout only): the
 * members with their ssh ports, the printed `~/.ssh/config` block, and the
 * selection and how to change it.
 */
export function renderPodOnboarding(c: {
  pod: PodPlan;
  members: readonly PodSummaryMember[];
  verify: PodVerifyResult;
  reach?: Reach | undefined;
}): string {
  const { pod, members } = c;
  const reach = c.reach ?? OVER_TLS;
  const selected =
    members.find((m) => m.plan.slug === pod.selected) ?? members[0]!;
  const lines: string[] = [];
  lines.push("## Dev pod ready");
  lines.push("");
  lines.push(`**Developer:** ${pod.user}`);
  lines.push(
    `**Web preview:** ${reach.origin(pod.apex)} → ${selected.plan.slug} (selected)`,
  );
  if (reach.shell) {
    lines.push("");
    lines.push(...memberTable(pod, members, reach));
    lines.push("");
    lines.push("### Shell");
    lines.push("");
    lines.push(
      "This host is this machine: a member opens with `docker exec`, with no tailnet and no ssh.",
    );
    lines.push("");
    lines.push("```bash");
    for (const m of members) lines.push(reach.shell(m.plan.slug));
    lines.push("```");
    lines.push(...podInside(pod, members, selected, c.verify.warnings));
    return `${lines.join("\n")}\n`;
  }
  lines.push(
    `**Tailnet device:** \`${pod.tailscaleHostname}\` (one for every repo)`,
  );
  lines.push("");
  lines.push(...memberTable(pod, members, reach));
  lines.push("");
  lines.push("### SSH access");
  lines.push("");
  lines.push("```bash");
  lines.push(...sshLines(pod, members, selected));
  lines.push("```");
  lines.push("");
  lines.push("Add to `~/.ssh/config`:");
  lines.push("");
  lines.push("```");
  lines.push(renderSshConfig(pod, members).replace(/\n$/, ""));
  lines.push("```");
  if (c.verify.hostKey) {
    // Pinned before the first connect, so a changed key is an alarm and not a
    // prompt: the same key shows up after every switch and rebuild (net holds it).
    lines.push("");
    lines.push(
      `The pod's ssh host key (\`${keyFingerprint(c.verify.hostKey.split(" ")[1] ?? "")}\`). Add it to \`~/.ssh/known_hosts\` before you first connect, and ssh will refuse a pod that presents another:`,
    );
    lines.push("");
    lines.push("```");
    lines.push(`${pod.tailscaleHostname} ${c.verify.hostKey}`);
    lines.push("```");
  }
  lines.push("");
  lines.push(
    `> \`${pod.tailscaleHostname}\` is the pod's Tailscale MagicDNS name — you must be on the tailnet to connect; the full \`*.ts.net\` name also works. Every member checks your key through its own source (${members.map((m) => `${m.plan.service}: ${keySourceText(m.manifest, pod.user)}`).join("; ")}).`,
  );
  if (members.some((m) => m.manifest.features.mosh)) {
    lines.push("");
    lines.push(
      "Mosh (recommended for mobile): in Termius, open the host → **Protocol → Mosh**, same hostname. It stays connected through backgrounding and network switches.",
    );
  }
  lines.push("");
  lines.push("### Switching the public repo");
  lines.push("");
  lines.push(
    `\`${pod.apex}\` and \`:22\` reach **${selected.plan.slug}**. ${members.length > 1 ? "Every member keeps running" : "The member keeps running"}; a switch moves only the route:`,
  );
  lines.push("");
  lines.push("```bash");
  for (const m of members)
    if (m.plan.slug !== pod.selected) lines.push(...switchLines(pod, m.plan));
  if (members.length === 1) lines.push(...switchLines(pod, selected.plan));
  lines.push("```");
  lines.push(...podInside(pod, members, selected, c.verify.warnings));
  return `${lines.join("\n")}\n`;
}

/** The end of a pod's card: what runs inside a member, and the warnings. */
function podInside(
  _pod: PodPlan,
  _members: readonly PodSummaryMember[],
  selected: PodSummaryMember,
  warnings: readonly string[],
): string[] {
  const lines: string[] = [];
  lines.push("");
  lines.push("### Inside a member");
  lines.push("");
  lines.push("Services auto-start on boot. To (re)start them manually:");
  lines.push("```bash");
  lines.push(
    "factory-start        # every Procfile entry as a tmux window (+ one per workspace)",
  );
  lines.push(
    "factory-sync         # fast-forward the repo, run hooks.sync, pull every workspace",
  );
  lines.push(`tmux attach -t ${selected.manifest.services.tmuxSession}`);
  lines.push("```");
  if (warnings.length) {
    lines.push("");
    lines.push("### Warnings");
    lines.push("");
    for (const w of warnings) lines.push(`- ${w}`);
  }
  return lines;
}

/** The card after a switch: what the apex and `:22` now reach, and how to switch back. */
export function renderSelection(c: {
  pod: PodPlan;
  member: PodSummaryMember;
  verify: SelectVerifyResult;
  reach?: Reach | undefined;
}): string {
  const { pod, member } = c;
  const reach = c.reach ?? OVER_TLS;
  const lines = [
    `## Dev pod switched — ${pod.user}`,
    "",
    "| | |",
    "|---|---|",
    `| **Selected** | ${member.plan.slug} (\`${member.plan.service}\`) |`,
    `| **Preview** | ${reach.origin(pod.apex)}${member.plan.health} → HTTP ${c.verify.publicStatus ?? "not probed"} |`,
    reach.shell
      ? `| **shell** | \`${reach.shell(member.plan.slug)}\` |`
      : `| **ssh** | \`ssh ${member.manifest.repo.user}@${pod.tailscaleHostname}\` → :${c.verify.frontDoor} (\`${member.plan.service}\`) |`,
    "",
    "Every other member keeps running on its own port; only the route moved. To switch again:",
    "",
    "```bash",
    ...pod.members
      .filter((m) => m.slug !== member.plan.slug)
      .flatMap((m) => switchLines(pod, m)),
    "```",
    ...(c.verify.warnings.length
      ? ["", "### Warnings", "", ...c.verify.warnings.map((w) => `- ${w}`)]
      : []),
    "",
  ];
  return lines.join("\n");
}

export function renderPodSyncSummary(c: {
  pod: PodPlan;
  members: readonly (PodSummaryMember & { branch: string })[];
  reach?: Reach | undefined;
}): string {
  const { pod } = c;
  const reach = c.reach ?? OVER_TLS;
  return [
    `## Dev pod sync — ${pod.user}`,
    "",
    `| Member | Branch synced | ${reach.shell ? "shell" : "ssh"} |`,
    "|---|---|---|",
    ...c.members.map(
      (m) =>
        `| ${m.plan.slug} (\`${m.plan.service}\`) | ${m.branch} | \`${reach.shell ? reach.shell(m.plan.slug) : `ssh -p ${m.plan.sshPort} ${m.manifest.repo.user}@${pod.tailscaleHostname}`}\` |`,
    ),
    "",
    `**Preview:** ${reach.origin(pod.apex)} (${pod.selected})`,
    "",
  ].join("\n");
}

export function renderPodTeardownSummary(c: {
  pod: PodPlan;
  volumesRemoved: boolean;
}): string {
  return [
    `## Dev pod ${c.volumesRemoved ? "purged" : "torn down"}`,
    "",
    `**Developer:** ${c.pod.user}`,
    `**Members:** ${c.pod.members.map((m) => m.slug).join(", ")}${c.pod.workspaces.length ? ` (workspaces: ${c.pod.workspaces.map((w) => w.slug).join(", ")})` : ""}`,
    "",
    c.volumesRemoved
      ? "Volumes removed: every member's database, clone and SSH keys, and the shared workspaces, are gone."
      : "Volumes kept: each member's database and clone survive (a member whose file says `teardown.preserveVolumes: false` lost its own); **provision** re-attaches them.",
    "",
    "To re-create: run **container provision**.",
    "",
  ].join("\n");
}
