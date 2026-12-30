// What to do next in an HQ: the first thing a person or an agent is missing, with the command that
// makes it. `hq status` prints it, so the first command anyone runs says where to go; it reads the
// fleet's report (`fleet list --json`) and the disk, runs nothing and writes nothing.
//
// The ladder, first gap first:
//   1. no HQ here (no `.hq/factory.yml`)            -> make one (the `setup` skill, `hq init`)
//   2. a repository of the fleet is not checked out -> `hq fleet clone` (in a cloud sandbox, the platform's
//      own step first: the repository is added to the session or selected for the environment)
//      then, where the sandbox script's last run failed -> run it again after the fix
//   3. a container repository has no dev-container file -> `hq init --dir <dir>`
//   4. a container repository does not declare the standard -> `hq standard adopt --dir <dir>`
//   5. a checked-out repository has no rules file   -> `hq standard sync --dir <dir>` (dry run first)
// and when nothing is missing, whether this HQ runs anywhere yet. That is read from two files an answer
// leaves, never from a stored flag: a host spec (`.hq/hosts/*.yml`: it runs on a cloud or a machine) or a
// committed sandbox script (`.hq/sandbox-setup.sh`: it runs in a sandbox). With neither, the person has not
// said where, and the last line tells the agent to ask (the `setup` skill's first section).
//
// Around the ladder are the four STEPS a person grows through (docs/growing.md): one repository, several, a
// server of their own, a team. `stepOf` reads which one this folder is on from its files alone, and
// `stepUp` is the one line that offers the next.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";

/** Whether a repository holds a dev-container file at one of the standard's places. */
const hasDevcontainer = (dir) => {
  const at = path.join(dir, ".devcontainer");
  return (
    existsSync(path.join(at, "devcontainer.json")) ||
    existsSync(path.join(dir, ".devcontainer.json")) ||
    (existsSync(at) &&
      readdirSync(at).some((d) =>
        existsSync(path.join(at, d, "devcontainer.json")),
      ))
  );
};

/** One gap: {id, repo, why, command}. */
const gap = (id, repo, why, command) => ({ id, repo, why, command });

/**
 * The gaps of an HQ, in the order to close them.
 * `list` is `fleet list --json`'s object, or null with `note` (the engine's own sentence) when there is no HQ.
 * `record` is the sandbox script's record of its last run, where there is one.
 */
export function gapsOf(list, { record } = {}) {
  if (!list?.hq) {
    return [
      gap(
        "no-hq",
        null,
        "this folder is not an HQ yet: there is no `.hq/factory.yml` here or above",
        "hq setup repo   (one repository), or hq setup fleet --repo <owner/name> --repo <owner/name> --users <login>   (several, in one HQ)",
      ),
    ];
  }
  const repos = Array.isArray(list.repos) ? list.repos : [];
  const out = [];
  const missing = repos.filter((r) => r.present === false).map((r) => r.name);
  if (missing.length)
    out.push(
      gap(
        "not-cloned",
        missing.join(", "),
        `${missing.length} repositor${missing.length === 1 ? "y is" : "ies are"} in the fleet file and not checked out: ${missing.join(", ")}`,
        "hq fleet clone",
      ),
    );
  if (record?.status === "failed") {
    const names = (record.repos ?? [])
      .filter((r) => r.state === "failed")
      .map((r) => r.name)
      .join(", ");
    out.push(
      gap(
        "setup-failed",
        names || null,
        `the sandbox's last setup run failed${names ? ` for ${names}` : ""}: fix what its log names (${record.log}), then run it again`,
        `bash .hq/${SANDBOX_SCRIPT_FILE}`,
      ),
    );
  }
  for (const r of repos) {
    if (r.present === false || !r.dir) continue;
    if (r.kind === "container" && !hasDevcontainer(r.dir))
      out.push(
        gap(
          "no-devcontainer",
          r.name,
          `${r.name} has no dev-container file, so no container can be made for it`,
          `hq init --dir ${r.path ?? r.dir}`,
        ),
      );
    if (
      r.kind === "container" &&
      !existsSync(path.join(r.dir, "orchestrator.config.ts"))
    )
      out.push(
        gap(
          "no-standard",
          r.name,
          `${r.name} does not declare the HQ's standard (no orchestrator.config.ts): its layout, checks and pipelines are its own`,
          `hq standard adopt --dir ${r.path ?? r.dir}   (the plan; changes nothing)`,
        ),
      );
    if (!Array.isArray(r.rules) || r.rules.length === 0)
      out.push(
        gap(
          "no-rules",
          r.name,
          `${r.name} has no AGENTS.md: an agent that works there has no rules to read first`,
          `hq standard sync --dir ${r.path ?? r.dir}   (a dry run; --write creates the missing files)`,
        ),
      );
  }
  return out;
}

/** Whether the HQ's `.hq/hosts/` holds a host spec. */
export function hasHost(list) {
  const root = list?.hq?.root;
  if (!root) return false;
  try {
    return readdirSync(path.join(root, "hosts")).some((f) =>
      /\.ya?ml$/.test(f),
    );
  } catch {
    return false;
  }
}

/** The sandbox script's file name inside the HQ's `.hq/` folder (`hq sandbox setup --out .hq/sandbox-setup.sh`). */
export const SANDBOX_SCRIPT_FILE = "sandbox-setup.sh";

/** Where this HQ runs, from the files an answer leaves: "host" (a host spec), "sandbox" (a committed script), or "none". */
export function runsWhere(list) {
  if (hasHost(list)) return "host";
  const root = list?.hq?.root;
  return root && existsSync(path.join(root, SANDBOX_SCRIPT_FILE))
    ? "sandbox"
    : "none";
}

const WHERE_LINES = {
  host: [],
  sandbox: [],
  none: [
    "ask: this HQ does not run anywhere yet (no host spec, no sandbox script). Unless the person came with a task, ask where",
    '  (here, in this environment, or on GitHub in a cloud they control) and who does the steps: the `setup` skill ("Where") has the question',
  ],
};

/** The starter script's place in a repository (`hq setup repo`). */
const STARTER = [".devcontainer", SANDBOX_SCRIPT_FILE];

/** Whether `from` is in a repository that `hq setup repo` set up. */
export function hasStarter(from) {
  for (let dir = path.resolve(from); ; dir = path.dirname(dir)) {
    if (existsSync(path.join(dir, ...STARTER))) return true;
    if (existsSync(path.join(dir, ".git")) || dir === path.dirname(dir))
      return false;
  }
}

/** The four steps, by the names every page uses: what each gives, what it needs, and its one command. */
export const STEPS = [
  {
    name: "one repository",
    gives: "one script that sets up its cloud agent sessions",
    needs: "GitHub",
    command: "hq setup repo",
  },
  {
    name: "several repositories",
    gives: "one session sees them all, with one set of rules",
    needs: "GitHub",
    command: "hq setup fleet --repo <owner/name> --repo <owner/name>",
  },
  {
    name: "your own server",
    gives: "a pod that stays up, opened from a phone or an editor",
    needs: "a server or a cloud account, and a domain",
    command: "hq setup host --profile <name>",
  },
  {
    name: "your team",
    gives: "a pod for each person, and shared boards",
    needs: "each person's GitHub login",
    command: "hq team add <login>",
  },
];

/**
 * The step this folder is on, 0 (none yet) to 4, from its files: the starter script, the fleet file, a host
 * spec, and a gateway with more than one person admitted (an organisation, or two logins).
 */
export function stepOf(list, { starter = false } = {}) {
  if (!list?.hq) return starter ? 1 : 0;
  if (!hasHost(list)) return 2;
  const { orgs = [], users = [] } = list.team ?? {};
  return gatewayOf(list) && (orgs.length > 0 || users.length > 1) ? 4 : 3;
}

/** The first line about the step, and nothing where there is none yet. */
export const stepLines = (step) =>
  step === 0
    ? []
    : [`step: ${step} of ${STEPS.length}, ${STEPS[step - 1].name}`];

/** The step after this one, offered once: what it gives, what it needs, and the command. */
export function stepUp(step) {
  const next = STEPS[step];
  return next && step > 0
    ? [
        `then, when you need it: ${next.name}: ${next.gives} (needs ${next.needs}): ${next.command}`,
      ]
    : [];
}

/** The gateway a host spec of this HQ runs (`gateway.host`), as the URL to sign in to, or null. */
export function gatewayOf(list) {
  const dir = path.join(list.hq.root, "hosts");
  if (!existsSync(dir)) return null;
  for (const file of readdirSync(dir).sort()) {
    if (!/\.ya?ml$/.test(file)) continue;
    const text = readFileSync(path.join(dir, file), "utf8");
    // The block is indented lines, comments and blanks; its first `host:` is the public name.
    const block =
      /^gateway:[^\S\n]*(?:#.*)?\n((?:[^\S\n]+.*\n|#.*\n|\n)*)/m.exec(
        `${text}\n`,
      )?.[1];
    const host = /^\s+host:\s*["']?([A-Za-z0-9.-]+)["']?\s*(?:#.*)?$/m.exec(
      block ?? "",
    )?.[1];
    if (host) return `https://${host}`;
  }
  return null;
}

/**
 * The one line (or two) `hq status` ends with, then the step up, and, if no answer is on disk yet, the
 * question to ask. `platform` is the cloud sandbox this session is in (`platforms.mjs`), or null.
 */
export function nextLines(gaps, list, { platform = null, step = 0 } = {}) {
  const runs = runsWhere(list);
  // With no HQ at all, the gap line already sends the agent to the `setup` skill.
  const where = list ? WHERE_LINES[runs] : [];
  if (gaps.length) {
    const first = gaps[0];
    const lines = [
      `next: ${first.why}`,
      // `hq` cannot widen git access: a sandbox may have to be given the repository first.
      ...(first.id === "not-cloned" && platform
        ? [`  ${platform.beforeClone(first.repo)}`]
        : []),
      `  run: ${first.command}`,
    ];
    if (gaps.length > 1)
      lines.push(
        `  (${gaps.length - 1} more after this one; hq status --json lists them)`,
      );
    return runs === "none" ? [...lines, ...where] : lines;
  }
  return [
    "next: nothing is missing here; `hq doctor` checks the rest",
    ...(where.length ? where : stepUp(step)),
  ];
}
