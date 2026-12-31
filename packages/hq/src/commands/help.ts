// What `hq help` prints.
import { GROUPS, VERBS } from "../../../coordinator/src/commands/table.ts";
import { STEPS } from "../fleet/next.ts";

/** The engine's verbs. The engine judges a word itself; this list tells one from a typing error where there is no engine. */
export const ENGINE_VERBS = [
  "fleet",
  "host",
  "gateway",
  "egress",
  "features",
  "devcontainer",
  "sandbox",
  "tailnet",
  "container",
  "ci",
  "validate",
  "plan",
  "resources",
  "secrets",
  "state",
  "setup",
  "team",
  "bootstrap",
  "infra",
  "init",
  "repo",
  "standard",
  "replicator",
  "profiles",
  "where",
  "try",
];
/** The engine's verbs whose first word is the coordinator's: matched on the first two words. */
export const ENGINE_PATHS = [
  "pod run",
  "pod runs",
  "pod sleep",
  "pod wake",
  "pod keep-awake",
  "pod storage",
];
export const HQ_VERBS = [
  "ready",
  "status",
  "change",
  "doctor",
  "skills",
  "version",
  "help",
  "trust",
  "untrust",
];

/** One group of the coordinator's verbs in a line: `pod status|sync  login`. */
function groupLine(group: string): string {
  const words = new Map<string, string[]>();
  for (const [verb, entry] of Object.entries(VERBS)) {
    if (entry.group !== group) continue;
    const [first = "", ...more] = verb.split(" ");
    const under = words.get(first) ?? [];
    if (more.length) under.push(more.join(" "));
    words.set(first, under);
  }
  return [...words]
    .map(([first, under]) =>
      under.length && !VERBS[first] ? `${first} ${under.join("|")}` : first,
    )
    .join("  ");
}

const engineLine = () => {
  const pod = ENGINE_PATHS.map((p) => p.split(" ")[1]).join("|");
  return `${ENGINE_VERBS.join(" ")} pod ${pod}   (the HQ, a laptop or CI; not in a pod)`;
};

/** Every verb, by the part that has it (`hq help --all`). */
export function allVerbs(): string {
  const rows: [string, string][] = [
    ...GROUPS.filter((g) => g !== "Other").map((g): [string, string] => [
      g,
      groupLine(g),
    ]),
    ["Engine", engineLine()],
    [
      "hq",
      `${HQ_VERBS.join(" ")}   (status [--json|--brief], doctor: every part that is here; ready: set this session up and say what is ready; change: one change over several repositories, seen as one; skills sync: the siblings' skills, linked; trust: which HQ folders hq may run)`,
    ],
  ];
  const width = Math.max(...rows.map(([group]) => group.length));
  const lines = rows.map(
    ([group, verbs]) => `  ${group.padEnd(width)}  ${verbs}`,
  );
  return `usage: hq <verb> [args]   (options go after the verb; hq <verb> --help for one)\n\n${lines.join("\n")}\n`;
}

/** The verbs of most days. */
const EVERY_DAY: readonly (readonly [command: string, says: string])[] = [
  ["hq ready", "set this session up, and say which repositories are ready"],
  ["hq status", "where you are, and the one next thing to do"],
  ["hq doctor", "what is wrong here, and how to fix it"],
  ["hq fleet list", "the repositories, and which are checked out"],
  ["hq fleet clone", "fetch the ones that are not"],
  ["hq team list", "who may hold a pod"],
  ["hq login", "sign in to your team's gateway"],
  ["hq board", "read and post on the team's board"],
  ["hq pod status", "the pod you are in"],
  ["hq worktree add <label>", "a second set of checkouts, for parallel work"],
];

/** The short help: the four steps with their commands (a pod takes none of them), then the everyday verbs. Fits a small screen. */
export function shortHelp({ withSteps }: { withSteps: boolean }): string {
  const steps = STEPS.map((s, i): [string, string] => [
    s.command.split(" --repo")[0] ?? "",
    `${i + 1}. ${s.name}: ${s.gives}`,
  ]);
  const shown = [...(withSteps ? steps : []), ...EVERY_DAY];
  const width = Math.max(...shown.map(([command]) => command.length));
  const row = ([command, says]: readonly [string, string]) =>
    `  ${command.padEnd(width)}  ${says}`;
  return [
    "usage: hq <verb> [args]   (hq <verb> --help for one, hq help --all for every verb)",
    "",
    ...(withSteps
      ? [
          "See it work first, on this machine (Linux with Docker; no server, no account):",
          row([
            "hq try",
            "a container of a public repository, with the coding agents in it; hq try down --yes removes it",
          ]),
          "",
          "Start with one repository, and go on when you need to. Each shows what it would do; add --write to do it.",
          "The server's writes its own file, and creates nothing until you approve its preview.",
          ...steps.map(row),
          "  A pod is your repositories in containers. <login> is a GitHub login. <name> is what you have:",
          "  docker, ssh, hetzner or aws (hq profiles says what each needs).",
          "",
        ]
      : []),
    "Every day:",
    ...EVERY_DAY.map(row),
    "",
  ].join("\n");
}
