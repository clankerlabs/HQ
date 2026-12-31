import * as path from "node:path";
import { z } from "zod";
import { issuePath } from "../validate/issues.ts";
import { unresolvablePlaceholders } from "./template.ts";
import { AccessSchema } from "./access.ts";
import { FleetAllowSchema } from "./allow.ts";
import { experimental } from "./experimental.ts";
import { HostSpecSchema } from "./host.ts";
import { GITHUB_REPO_PATTERN, HostnameTemplate, HostRef } from "./refs.ts";
import {
  GIT_REF_PATTERN,
  hasControl,
  HttpsUrl,
  OAuthScope,
  OneLine,
  RepoFilePath,
  WorkerArgv,
} from "./safe.ts";

/** What every `allow` block says about itself in the generated schema. */
const ALLOW_DESCRIPTION =
  "What the HOST OWNER grants this entry beyond a plain container: `env.computed` scripts on the runner (`computed`), the stored secrets its `env.secrets` may read (`secrets`), the one pull token and registry (`pullToken`), the secrets the egress proxy may attach and where (`egressSecrets`), the host's shared resources (`resources`). Default: nothing; a request in the repository's dev-container file outside the grant is refused by `validate` and by every verb.";

/**
 * The fleet file — `factory.yml`, `version: 1`. One
 * per HOST, owned by the host owner: the host spec (by ref or inline) plus
 * the list of repositories whose developer containers this host runs. Each
 * repo describes its OWN container in a standard `.devcontainer/
 * devcontainer.json` at the pinned `ref`; the fleet says which repos, at
 * which ref, and WHO may hold a container for each.
 *
 * `version: 1` identifies the fleet format. Repository container settings
 * live only in each repo's standard devcontainer.json.
 *
 * `access` lives HERE, per entry, and not in the repo's devcontainer.json:
 * the fleet file is the host owner's,
 * so "who may hold a container on this host" is stated by the party that
 * owns the host. A repo cannot grant itself a host.
 */

const FLEET_VERSION = 1 as const;

/** The default path a repo's dev-container file is read from — the standard's own. */
export const DEFAULT_DEVCONTAINER_PATH = ".devcontainer/devcontainer.json";

/** A full git object id. A `ref` that matches this is pinned; anything else is a branch (or tag) resolved at read time. */
const SHA_PATTERN = /^[0-9a-f]{40}$/;
export function isSha(ref: string): boolean {
  return SHA_PATTERN.test(ref);
}

/**
 * `repos[].url`: either the https GitHub URL (`https://github.com/owner/name`,
 * optional `.git` / trailing `/`) or the bare `owner/name` slug. Both spell
 * ONE repository; `normaliseRepoUrl` returns both spellings so a reader can
 * log the slug and clone the URL without re-deriving either.
 */
const GITHUB_URL_PATTERN =
  /^https:\/\/github\.com\/([a-zA-Z0-9]([a-zA-Z0-9-]{0,37}[a-zA-Z0-9])?)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/;

export interface RepoIdentity {
  /** `https://github.com/owner/name` — canonical, no `.git`, no trailing slash. */
  url: string;
  /** `owner/name`. */
  slug: string;
  owner: string;
  name: string;
}

export function normaliseRepoUrl(input: string): RepoIdentity | null {
  const asUrl = GITHUB_URL_PATTERN.exec(input);
  if (asUrl) {
    const owner = asUrl[1]!;
    const name = asUrl[3]!;
    return {
      url: `https://github.com/${owner}/${name}`,
      slug: `${owner}/${name}`,
      owner,
      name,
    };
  }
  if (GITHUB_REPO_PATTERN.test(input)) {
    const [owner, name] = input.split("/") as [string, string];
    return {
      url: `https://github.com/${owner}/${name}`,
      slug: input,
      owner,
      name,
    };
  }
  return null;
}

/**
 * The pod's SHARED ROOT: the one mount path the `workspace-data` volume takes
 * in every member (the workspace clones, the sibling mount points and the
 * root's tool-server file). The ONE place the path is written in the engine —
 * `podWorkspacePath` (plan.ts) derives every member's and every workspace
 * entry's checkout from it, `pod/build.ts` puts the mount in the pod model from it, and the
 * validate refusals and schema descriptions that SHOW the path to a user
 * interpolate it, so the path cannot drift between what we mount and what we
 * tell people we mounted. The VOLUME key is `POD_WORKSPACE_VOLUME` and is a
 * separate name: moving this path remounts the same volume elsewhere.
 */
export const POD_WORKSPACE_DIR = "/workspace";

/**
 * A repository's MEMBER NAME — the lowercased repository name, the ONE
 * identity every per-repository thing derives from: the pod member's service
 * and volume keys, its checkout at `/workspace/<name>`, and the
 * name of the pod's gateway workspace when the repository is the pod's
 * default one (a pod coordinates in `coordinationRepo`). Takes either spelling `normaliseRepoUrl` takes; any other
 * URL falls back to its last path segment, `.git` stripped.
 */
export function memberName(repo: string): string {
  const id = normaliseRepoUrl(repo);
  const name =
    id?.name ??
    (repo.replace(/\/+$/, "").split("/").pop() ?? "").replace(/\.git$/, "");
  return name.toLowerCase();
}

/**
 * The repository a pod COORDINATES in: the one whose member name IS the pod's
 * gateway workspace. No entry is flagged for it; the choice is made from the
 * pod itself — the `pod.default` entry (the repository the public name loads
 * first), else the first enabled entry in file order — so a workspace is named
 * once and nothing else spells it. EVERY enabled repository of the fleet is
 * tracked in that workspace (`gatewayRepos` in host/gateway.ts gates
 * sign-in on push access to any of them; the pod registers each with the
 * workspace at boot). Disabled entries never count; `undefined` for a fleet
 * with no enabled entry.
 */
export interface CoordinationRepo {
  /** `owner/name` of the repository the workspace is named for. */
  slug: string;
  /** `https://github.com/owner/name`. */
  url: string;
  /** Its member name — the workspace, and the name of its `/workspace/<name>` checkout. */
  name: string;
}

export function coordinationRepo(fleet: {
  pod?: { default?: string | undefined } | undefined;
  repos: readonly { url: string; enabled?: boolean }[];
}): CoordinationRepo | undefined {
  const enabled = fleet.repos
    .filter((r) => r.enabled !== false)
    .map((r) => normaliseRepoUrl(r.url))
    .filter((id): id is NonNullable<typeof id> => id !== null);
  const want = fleet.pod?.default
    ? normaliseRepoUrl(fleet.pod.default)?.slug.toLowerCase()
    : undefined;
  const chosen =
    (want && enabled.find((id) => id.slug.toLowerCase() === want)) ||
    enabled[0];
  if (!chosen) return undefined;
  return {
    slug: chosen.slug,
    url: chosen.url,
    name: memberName(chosen.url),
  };
}

const RepoUrl = z
  .string()
  .refine((s) => normaliseRepoUrl(s) !== null, {
    message:
      "a GitHub repository as `https://github.com/<owner>/<name>` or `<owner>/<name>`",
  })
  .describe(
    "The repository, as its https GitHub URL or the bare `owner/name` slug. Normalised to both.",
  );

/**
 * A git ref the contents API accepts: a branch or tag name, or a 40-hex sha.
 * The name rules are git's own (`git check-ref-format`) reduced to what a
 * URL can carry: no whitespace, no `..`, no leading `-` or `/`, no `.lock`.
 */
const GitRef = z
  .string()
  .regex(
    GIT_REF_PATTERN,
    "a branch or tag name, or a 40-character commit sha (letters, digits and `. _ - / + @`; no blanks, quotes, `$`, backticks or `..`, and not starting with `-`)",
  )
  .describe(
    "Branch or tag (resolved to a sha at every sync and recorded in the summary) or a 40-hex sha (pinned). `ref: develop` means whatever develop is at sync time.",
  );

const DevcontainerPath = z
  .string()
  .regex(
    /^(?!\/)(?!.*(^|\/)\.\.(\/|$))[^\s]+\.json$/,
    "a repo-relative path to a .json file (no leading `/`, no `..`)",
  );

/**
 * `repos[].devcontainer`: the path of the repo's dev-container file, or
 * `false` for a WORKSPACE entry — a repo the developer's pod
 * clones at `/workspace/<name>` on the shared volume but runs no container
 * for. A workspace entry's `ref` still resolves to a sha (one GitHub call)
 * and its `access` is still required: the clone is made with the pod's
 * credential, so the host owner still says who may hold it.
 */
const DevcontainerField = z
  .union([DevcontainerPath, z.literal(false)])
  .default(DEFAULT_DEVCONTAINER_PATH)
  .describe(
    `Path of the dev-container file inside the repo, read at \`ref\` through the GitHub contents API — or \`false\` for a workspace-only entry: no container, a clone at \`${POD_WORKSPACE_DIR}/<name>\` in every member of the developer's pod (needs \`pod:\`).`,
  );

/**
 * The pod's ssh ports ("SSH access"): every container member of a
 * developer's pod runs its own sshd on a distinct port of the pod's ONE
 * tailnet address. `:22` is the front door — a redirect to the SELECTED
 * member — so no member may claim it. The default is positional
 * (`POD_SSH_PORT_BASE` + the 1-based index among container entries, in file
 * order, disabled entries counted); pinning `pod.sshPort` keeps a member's
 * port across a reorder. `sshPortAssignments` is the one place the rule lives.
 */
const POD_SSH_PORT_BASE = 2200;
export const POD_FRONT_DOOR_PORT = 22;

const SshPort = z
  .int()
  .min(1)
  .max(65535)
  .refine((p) => p !== POD_FRONT_DOOR_PORT, {
    message:
      "port 22 is the pod's front door (it reaches the SELECTED member); a member's sshd is a distinct port — leave `pod.sshPort` out for the positional default (2201, 2202, …) or pin another port",
  });

/** Does this entry run in its own network namespace (`repos[].pod.isolated`)? */
export function isIsolatedEntry(repo: {
  pod?: { isolated?: boolean | undefined } | undefined;
}): boolean {
  return repo.pod?.isolated === true;
}

/** `repos[].pod.start`: `auto` (the default), `on-demand`, or `clone` — see `PodMember`. */
const POD_START_MODES = ["auto", "on-demand", "clone"] as const;
export type PodStartMode = (typeof POD_START_MODES)[number];
const PodStart = z.enum(POD_START_MODES);

const PodMember = z
  .object({
    sshPort: SshPort.optional().describe(
      "The sshd port of this repo's container inside the developer's pod (`ssh -p <port> developer@dev-<user>`). Default: 2200 + this entry's 1-based position among container entries (disabled entries counted). Pin it to survive reordering.",
    ),
    sibling: z
      .boolean()
      .default(true)
      .describe(
        `With \`pod.siblings\` on, this repo's checkout is mounted read-write in every member at \`${POD_WORKSPACE_DIR}/<name>\`. \`false\` keeps this one tree inside its own container (that member still sees the others).`,
      ),
    isolated: z
      .boolean()
      .optional()
      .describe(
        experimental(
          "`true` runs this repo's container in its OWN network namespace instead of the pod's shared one (`network_mode: service:net`): it may run inner Docker and own 5432/6379, and it is reached with `ssh -J` through the pod (`ssh -J <user>@dev-<user> -p <sshPort> <user>@<its address>`), never by `:22` or `select`. It stays behind the pod's egress proxy: its only exit is the same proxy, it has no tailnet device, and the pod must run the proxy (docs/fleet.md).",
        ),
      ),
    start: PodStart.optional().describe(
      `How this repo joins a developer's pod. \`auto\` (the default): its container is always part of the pod. \`on-demand\`: the repo is a workspace clone at \`${POD_WORKSPACE_DIR}/<name>\` until a developer selects it (\`container select --entry\`), which starts that one container and leaves every other member as it is; it stays started until the pod is rebuilt without it. \`clone\`: a workspace clone only — its dev-container file is never read and no container ever starts.`,
    ),
  })
  .strict()
  .describe("Per-member pod settings (needs a top-level `pod:`).");

/** The default pod templates: the legacy `dev-{user}` shape — ONE domain per developer. */
export const POD_DEFAULTS = {
  hostnames: {
    default: "dev-{user}.{zone}",
    port: "{port}-dev-{user}.{zone}",
  },
  tailscale: { hostname: "dev-{user}" },
} as const;

/**
 * Top-level `pod:` — present means the fleet is a POD fleet:
 * every developer holds one pod `dev-{user}` on this host — a container per
 * repo with a dev-container file, a workspace clone per repo without one —
 * behind ONE public apex and ONE tailnet device. Absent, the fleet keeps
 * the single-container shape, one container per developer.
 *
 * The templates are the POD's, not any repo's: every member's routes render
 * with them, so `{repo}` cannot appear in `hostnames.default` (one apex for
 * the whole pod) and a member whose own file DECLARES different templates
 * is refused by `validate` (an absent block takes the pod's).
 */
/** `pod.hostnames.portScope`: `shared` (the default) or `member`. */
const POD_PORT_SCOPES = ["shared", "member"] as const;
type PodPortScope = (typeof POD_PORT_SCOPES)[number];
const PodPortScope = z.enum(POD_PORT_SCOPES);

const PodHostnames = z
  .object({
    default: HostnameTemplate.default(POD_DEFAULTS.hostnames.default).describe(
      "The pod's apex — the ONE public name that loads the SELECTED repo. Must contain `{user}`, must not contain `{repo}`, must end in `.{zone}`.",
    ),
    port: HostnameTemplate.default(POD_DEFAULTS.hostnames.port).describe(
      "Every other public port of the selected member, by the port's NAME. Must contain `{user}` and `{port}`, must end in `.{zone}`; with `portScope: member` it may also contain `{repo}` (the member's name).",
    ),
    portScope: PodPortScope.optional().describe(
      "Who owns a public port name. `shared` (the default): a name belongs to ONE member of the pod and the same name in two members is refused. `member`: names are per member — put `{repo}` in `port` so two repos can both declare `app` and still render distinct hostnames; the apex still belongs to the selected member.",
    ),
  })
  .strict()
  .prefault({});

const PodTailscale = z
  .object({
    hostname: z
      .string()
      .min(1)
      .default(POD_DEFAULTS.tailscale.hostname)
      .describe(
        "The pod's ONE tailnet device name (a single label with `{user}`); every member's sshd is a port on it.",
      ),
  })
  .strict()
  .prefault({});

/** `pod.sudo`: what a member's developer user may do as root. */
const PodSudo = z.enum(["full", "narrow", "setup", "none"]);
type PodSudo = z.infer<typeof PodSudo>;
/** `pod.tailnet`: whether a member's processes may open NEW connections to the tailnet. */
const PodTailnet = z.enum(["deny", "allow"]);
type PodTailnet = z.infer<typeof PodTailnet>;

/** The process cap every member gets when `pod.limits.pids` says nothing. */
export const POD_DEFAULT_PIDS = 4096;
/** The process cap of `net` and every sidecar: none runs a build. */
export const POD_SIDECAR_PIDS = 512;

/**
 * `pod.limits`: the ceiling on EACH member container, so one runaway build or
 * test loop cannot starve the host or the pod's other members. Every member
 * always carries a process cap; memory and cpu are written only when named
 * (a host's size is the owner's to know). Memory is also the swap ceiling,
 * so a member never borrows swap beyond it.
 */
/** `3g` / `2048m` (the shape `pod.limits.memory` takes) in MiB. */
export function memoryToMib(size: string): number {
  const m = /^([1-9][0-9]*)([mg])$/.exec(size);
  if (!m) throw new Error(`not a memory size: ${JSON.stringify(size)}`);
  return Number(m[1]) * (m[2] === "g" ? 1024 : 1);
}

const PodLimits = z
  .object({
    pids: z
      .int()
      .min(64)
      .optional()
      .describe(
        `The most processes (threads included) one member may run. Default ${POD_DEFAULT_PIDS}.`,
      ),
    memory: z
      .string()
      .regex(/^[1-9][0-9]*[mg]$/, "a size like `4g` or `2048m`")
      .optional()
      .describe(
        "The most memory (and swap) one member may use: a size like `8g` or `2048m`. Absent = no cap.",
      ),
    cpus: z
      .number()
      .positive()
      .optional()
      .describe(
        "The most CPUs one member may use, fractions allowed (`2`, `1.5`). Absent = no cap.",
      ),
  })
  .strict();

export const PodSchema = z
  .object({
    hostnames: PodHostnames,
    tailscale: PodTailscale,
    default: RepoUrl.optional().describe(
      "The repo a fresh pod shows at the apex (and behind `:22`) before anyone selects one — a CONTAINER entry of this file. Default: the first container entry.",
    ),
    siblings: z
      .boolean()
      .default(true)
      .describe(
        `Every member's checkout is mounted read-write in every member at \`${POD_WORKSPACE_DIR}/<name>\` (one developer, one uid, one trust domain; every member must declare the same \`repo.user\`). \`false\` keeps each tree inside its own container — the single-container shape's isolation.`,
      ),
    maxMembers: z
      .int()
      .min(1)
      .optional()
      .describe(
        "The most containers one developer's pod may run at once (entries with `pod.start: auto`, plus the on-demand ones a developer has started). Over the limit, `validate` and `provision` refuse and name the entries.",
      ),
    enforceBudget: z
      .boolean()
      .optional()
      .describe(
        "`true` turns the check of the members' summed `hostRequirements` against the host from a warning into a refusal. Default `false`.",
      ),
    limits: PodLimits.optional().describe(
      "A ceiling on each member container: processes (always, default 4096), memory and cpus (when named; a host that is this machine requires both, because its pods share the owner's computer).",
    ),
    sudo: PodSudo.optional().describe(
      "What may run as root in a member's container. `setup` (the default): the setup commands of the repository's dev-container file, as in an editor (`sudo` works in them, and a file written for `root` runs them as root); terminals and agents have no sudo and no docker group, and no process may gain privileges through a setuid program (`no-new-privileges`). `none`: not even those commands, so an agent that edits a setup script cannot use it to become root at the next start. `narrow`: only the few commands the pod itself offers. `full`: passwordless sudo for everything.",
    ),
    tailnet: PodTailnet.optional().describe(
      "`deny` (the default): a process of a member cannot open a NEW connection to the tailnet (your laptop, the host, other pods); replies to what reaches the pod (ssh, mosh, a dev server) still pass. `allow` restores the open tailnet.",
    ),
  })
  .strict()
  .describe(
    "Present → every developer holds a POD on this host: one container per repo with a dev-container file, a workspace clone per repo without one, ONE public name and ONE tailnet device for all of them. Absent → one container per developer per repo (the single-container shape).",
  );

/**
 * `access` is REQUIRED per entry, and `access.github` inside it: the whole
 * point of the block living here is that the host owner names who may hold a
 * container, and an entry that omits it would authorise everyone the caller
 * repo's `workflow_dispatch` does — the exact silent widening the v1 schema
 * already refuses for an empty `access.github` block.
 */
const FleetAccess = AccessSchema.refine((a) => a.github !== undefined, {
  path: ["github"],
  message:
    "a fleet entry's `access.github` names who may hold a container on this host (`org` or `users`); it cannot be omitted — the fleet file is where access is granted, the repo's devcontainer.json cannot grant itself a host",
});

/** A five-field cron expression (minute hour day-of-month month day-of-week), GitHub Actions' `schedule:` dialect. */
const CRON_FIELD =
  "(\\*|[0-9]+(-[0-9]+)?)(\\/[0-9]+)?(,(\\*|[0-9]+(-[0-9]+)?)(\\/[0-9]+)?)*";
const CRON_PATTERN = new RegExp(`^${CRON_FIELD}( ${CRON_FIELD}){4}$`);
const Cron = z
  .string()
  .regex(CRON_PATTERN, "a five-field cron expression, e.g. `0 6 * * *`")
  .describe(
    "When the sync workflow re-reads every repo at its ref and converges the host (`hq fleet sync`). Optional; GitHub Actions `schedule:` syntax.",
  );

const DAYS = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"] as const;

/** `sync.sleep`: pods nobody uses, asleep (container/sleep.ts, host/pod-sleep.sh). */
const SleepSchema = z
  .object({
    afterMinutes: z
      .number()
      .int()
      .min(10)
      .max(7 * 1440)
      .default(60)
      .describe(
        "How long nothing of a pod must have been in use before it sleeps: no ssh session, no program started from a terminal, no `pod run`, almost no processor time and almost no traffic. What the host cannot measure counts as in use. Default 60.",
      ),
    mode: z
      .enum(["watch", "stop"])
      .default("stop")
      .describe(
        "`stop` (the default) puts the pod to sleep: every container of it but its network one is stopped, and nothing is removed. `watch` stops nothing: the host only records when a pod would have slept and when it was next used (`hq fleet sleep`).",
      ),
    wakeOnSsh: z
      .boolean()
      .default(true)
      .describe(
        "The first ssh connection to a sleeping pod wakes it and goes on once it is up. `false`: only a verb (`pod wake`, `container provision`) or the schedule wakes it.",
      ),
    wakeOnWeb: z
      .boolean()
      .default(true)
      .describe(
        "Opening a sleeping pod's web address wakes it: the page loads once its app answers. Only a page a signed-in person opens does; a tab left open does not, and neither does a port with `auth: none`.",
      ),
    wakeOnMessage: z
      .boolean()
      .default(true)
      .describe(
        "A message its person writes to one of their own agents, in the agent's channel or naming it, wakes a sleeping pod within about a minute; the agent then answers. The host asks the gateway once a minute.",
      ),
    wake: z
      .object({
        at: z
          .string()
          .regex(/^([01][0-9]|2[0-3]):[0-5][0-9]$/, "a time such as `08:30`")
          .describe("The time of day the pods wake, `HH:MM`."),
        days: z
          .array(z.enum(DAYS))
          .min(1)
          .default(["mon", "tue", "wed", "thu", "fri"])
          .describe("On which days. Default: Monday to Friday."),
        timezone: z
          .string()
          .refine(isTimeZone, "a time zone such as `America/Sao_Paulo`")
          .default("UTC")
          .describe("The time zone `at` is in. Default `UTC`."),
      })
      .strict()
      .optional()
      .describe(
        "Wake every sleeping pod at a time of day, so it is up before its owner is. Absent: no schedule.",
      ),
    stopServer: z
      .boolean()
      .default(false)
      .describe(
        "With `mode: stop`: the server stops itself once every pod on it has slept for fifteen minutes. Only where a stopped server ends the bill for the machine (`machine.provider: aws`; its disk is still billed) and only on a host without the gateway. Nothing on the host can wake it then: `hq host wake` starts it, so it cannot go with `wake`.",
      ),
  })
  .strict()
  .refine((s) => !s.stopServer || s.mode === "stop", {
    path: ["stopServer"],
    message:
      "`stopServer` needs `mode: stop`: a pod that is only watched never sleeps",
  })
  .refine((s) => !s.stopServer || !s.wake, {
    path: ["stopServer"],
    message:
      "`stopServer` and `wake` do not go together: the schedule runs on the server, and a stopped one wakes nobody",
  });

/** `sync.sleep` as the engine reads it, every default filled. */
export type PodSleep = z.infer<typeof SleepSchema>;

function isTimeZone(name: string): boolean {
  if (!/^[A-Za-z][A-Za-z0-9_+/-]*$/.test(name)) return false;
  try {
    new Intl.DateTimeFormat("en", { timeZone: name });
    return true;
  } catch {
    return false;
  }
}

function hostUnionError(iss: z.core.$ZodRawIssue): string | undefined {
  if (iss.code !== "invalid_union") return undefined;
  const branch =
    typeof iss.input === "string"
      ? 0
      : typeof iss.input === "object" && iss.input !== null
        ? 1
        : -1;
  if (branch === -1)
    return "`host` is a host ref (`./hosts/<name>.yml`, `repo:<owner>/<repo>@<ref>:<path>.yml`) or an inline host spec";
  const sub = iss.errors[branch] ?? [];
  return `${branch === 0 ? "as a host ref" : "as an inline host spec"} — ${sub
    .map((i) => `${issuePath(i.path)}: ${i.message}`)
    .sort()
    .join("; ")}`;
}

/**
 * Rules the host owner sets for every repository environment the fleet runs
 * (`orchestrator infra --policy <factory.yml>`), evaluated next to the built-in
 * rules (data loss, DNS, protected stage). Absent = only the built-ins.
 */
const PolicySchema = z
  .object({
    allowedRegions: z
      .array(z.string().min(1))
      .min(1)
      .optional()
      .describe(
        "The only locations a server, database or bucket may be created in (compared case-insensitively with the component's `location` or `region`). A program asking for another is refused naming the rule `region`.",
      ),
    requiredLabels: z
      .record(z.string().regex(/^[A-Za-z0-9_.-]{1,63}$/), z.string())
      .optional()
      .describe(
        'Labels every labelled resource (servers) must carry. A value of `""` only requires the key. Refused naming the rule `label`.',
      ),
    protectedKinds: z
      .array(z.enum(["bucket", "database", "dns", "site", "secrets", "server"]))
      .optional()
      .describe(
        "Kinds of resource that are never deleted or replaced on ANY stage (a protected stage already protects every kind). A caller's `--allow-destroy` does not lift it. Refused naming the rule `protected-kind`.",
      ),
    maxStages: z
      .int()
      .min(1)
      .max(50)
      .optional()
      .describe(
        "The most stages one repository's environments file may declare. Refused naming the rule `stage-count`.",
      ),
  })
  .strict();
export type FleetPolicy = z.infer<typeof PolicySchema>;

/**
 * Top-level `agents:` — which COMMAND a worker is. `fleet run` starts one
 * worker per repository, in that repository's checkout, with a prompt made of
 * the HQ's worker rules, a skill when one is named, and the
 * task. The engine knows no worker by name: a worker is an argument list
 * (`schema/safe.ts` `WorkerArgv`: never a shell string, two slots), and this
 * block is the only place one is written. Absent, the fleet reads exactly as
 * it did before the block existed and `fleet run` says what to add.
 */
const DEFAULT_WORKER_RULES = ".agents/worker.md";
const WORKER_NAME_PATTERN = /^[a-z0-9]([a-z0-9_-]{0,38}[a-z0-9])?$/;
const WorkerName = z
  .string()
  .regex(
    WORKER_NAME_PATTERN,
    "a worker name: lowercase letters, digits, `-` and `_` (40 at most)",
  );

const AgentsSchema = z
  .object({
    default: WorkerName.describe(
      "The worker every repository gets unless its entry names another (`repos[].agent`). A key of `workers`.",
    ),
    workers: z
      .record(WorkerName, WorkerArgv)
      .refine((w) => Object.keys(w).length > 0, {
        message: "name at least one worker",
      })
      .describe(
        "The workers by name. Each is an argument list, never a shell string: the program (a name or a path), then its arguments. `{prompt}` in an argument is replaced by the prompt's text and `{promptFile}` by the path of the file that holds it; these are the only two slots and at least one must appear.",
      ),
    rules: RepoFilePath.default(DEFAULT_WORKER_RULES).describe(
      "The file of this repository whose text opens every worker's prompt: the rules a worker follows. A path relative to the fleet file.",
    ),
  })
  .strict()
  .describe(
    "Which command a worker is, for `fleet run`: one worker per repository, started in that repository's checkout next to this one. Absent, `fleet run` says what to add and every other verb is unchanged.",
  );
/**
 * Top-level `workspace:` — where the checkouts of the fleet's repositories are
 * on a person's disk. Absent, every repository is a folder next to the HQ
 * (`../<name>` from the repository that holds `.hq/`), which is also the shape of a pod; nothing reads this block
 * inside a pod. The team's choice is written here; one person's own choice
 * goes in the git-ignored `hq.local.yml` beside the fleet file, the
 * `HQ_WORKSPACE_ROOT` variable or `--workspace-root` (`fleet/layout.ts`).
 */
export const DEFAULT_WORKSPACE_ROOT = "../..";

/** The values of the fleet file's `agentFiles:`. */
export const AGENT_FILES_MODES = ["pointer", "none"] as const;
export type AgentFilesMode = (typeof AGENT_FILES_MODES)[number];

/** No control character, backslash or drive colon: a path that means the same on every machine. */
function isPortablePath(p: string): boolean {
  return !hasControl(p) && !p.includes("\\") && !p.includes(":");
}

/** A folder relative to something: the HQ's root (`root`), or the workspace root (`paths`). */
const RelativeFolder = z
  .string()
  .min(1)
  .max(512)
  .refine(
    (p) => isPortablePath(p) && !p.startsWith("/") && !p.startsWith("~"),
    {
      message:
        "a relative path written with `/` (no leading `/` or `~`, no backslash, no `:`, no control characters)",
    },
  );

/** A member name as `paths` keys it: the lowercased repository name, `memberName`'s answer. */
const MEMBER_NAME_KEY = /^[a-z0-9][a-z0-9._-]*$/;

const WorkspacePaths = z
  .record(
    z
      .string()
      .regex(
        MEMBER_NAME_KEY,
        "a member name: the repository's name in lowercase (what `fleet list` shows under NAME)",
      ),
    RelativeFolder.refine((p) => path.posix.normalize(p) !== ".", {
      message:
        "a folder under the workspace root, not the root itself: give each repository a folder of its own",
    }),
  )
  .describe(
    "A checkout whose folder is not its member name: the member name (what `fleet list` shows under NAME) → a folder relative to `root`. A repository not named here is `<root>/<name>`.",
  );

/** The shape both the fleet file's block and the local file's carry; they differ only in `root`. */
const workspaceShape = <R extends z.ZodType>(root: R) =>
  z
    .object({
      root,
      paths: WorkspacePaths.optional(),
    })
    .strict();

export const WorkspaceSchema = workspaceShape(
  RelativeFolder.default(DEFAULT_WORKSPACE_ROOT).describe(
    "The folder that holds the checkouts, relative to the folder of this file. Default `../..` (every repository is a folder next to the repository that holds `.hq/`). `../repos` puts them inside that repository (it must be git-ignored); `../../..` is a folder one level above the repository's parent.",
  ),
).describe(
  "Where the checkouts are on a person's disk. Absent: next to this repository. A person may override it, narrower, in the git-ignored `hq.local.yml` beside this file, with `HQ_WORKSPACE_ROOT`, or with `--workspace-root`. Never read inside a pod, which keeps every repository at `/workspace/<name>`.",
);

/**
 * `hq.local.yml`'s `workspace` block: the same keys, but `root` has no
 * default (absent means "the team's") and may be an absolute path, because
 * it describes this person's disk and nothing is shared.
 */
export const LocalWorkspaceSchema = workspaceShape(
  z
    .string()
    .min(1)
    .max(512)
    .refine((p) => !hasControl(p), {
      message: "a path without control characters",
    })
    .optional(),
);

export type FleetWorkspace = z.output<typeof WorkspaceSchema>;

/** Which of a repository's skills the HQ links: names or globs, one way or the other, never both. */
const SkillNames = z.array(
  z
    .string()
    .regex(
      /^[a-z0-9*?]+(?:-[a-z0-9*?]+)*$/,
      "a skill's folder name, or a glob of names (`*`, `?`)",
    ),
);
export const SkillFilterSchema = z.union([
  z.object({ only: SkillNames }).strict(),
  z.object({ except: SkillNames.min(1) }).strict(),
]);

const FleetRepoSchema = z
  .object({
    url: RepoUrl,
    ref: GitRef,
    devcontainer: DevcontainerField,
    access: FleetAccess,
    allow: FleetAllowSchema.optional().describe(ALLOW_DESCRIPTION),
    enabled: z
      .boolean()
      .default(true)
      .describe(
        "`false` keeps the entry in the file but excludes it from every read and sync — containers of a disabled repo are neither converged nor torn down.",
      ),
    pod: PodMember.optional(),
    owner: z
      .string()
      .regex(
        /^[a-z0-9][a-z0-9-]{0,38}$/,
        "a team slug: lowercase letters, digits and dashes",
      )
      .optional()
      .describe(
        "The team that owns this repository (a slug). `hq plan` and `fleet status` group by it, and the host's `gateway.admit.owners` admits by it. Optional.",
      ),
    agent: WorkerName.optional().describe(
      "The worker `fleet run` starts in this repository: a key of `agents.workers`. Default: `agents.default`.",
    ),
    skills: SkillFilterSchema.optional().describe(
      "Which of this repository's skills an agent in the HQ sees (`hq skills sync` links them as `<repo>--<skill>`): `only` these names, or every one `except` these; a name may be a glob (`*`, `?`), and `only: []` links none. An agent that works in the repository itself sees them all. Default: every skill.",
    ),
  })
  .strict();

/**
 * Is this entry a workspace clone — `devcontainer: false`, or `pod.start:
 * clone` (a dev-container file that is never read) — rather than a container
 * candidate? An `on-demand` entry is NOT one: its file is read and its
 * container is planned; the pod decides at provision whether it runs.
 */
export function isWorkspaceEntry(repo: {
  devcontainer: string | false;
  pod?: { start?: PodStartMode | undefined } | undefined;
}): boolean {
  return repo.devcontainer === false || repo.pod?.start === "clone";
}

/** Is this container entry one a developer starts on demand (`pod.start: on-demand`)? */
export function isOnDemandEntry(repo: {
  devcontainer: string | false;
  pod?: { start?: PodStartMode | undefined } | undefined;
}): boolean {
  return repo.devcontainer !== false && repo.pod?.start === "on-demand";
}

export interface SshPortAssignment {
  /** Index into `repos[]`. */
  index: number;
  /** `owner/name`, when the url normalises (the schema refuses it otherwise). */
  slug: string | null;
  sshPort: number;
  /** `true` when `pod.sshPort` pinned it; `false` for the positional default. */
  explicit: boolean;
}

/**
 * The ssh port of every CONTAINER entry, in file order — the ONE rule
 * (`POD_SSH_PORT_BASE` + 1-based index among container entries, disabled
 * counted; an explicit `pod.sshPort` wins). Pure: the schema's duplicate
 * check, the reader, the pod plan and the tests all call this.
 */
export function sshPortAssignments(fleet: {
  repos: readonly {
    url: string;
    devcontainer: string | false;
    pod?:
      | { sshPort?: number | undefined; start?: PodStartMode | undefined }
      | undefined;
  }[];
}): SshPortAssignment[] {
  const out: SshPortAssignment[] = [];
  let position = 0;
  fleet.repos.forEach((r, index) => {
    if (isWorkspaceEntry(r)) return;
    position += 1;
    const pinned = r.pod?.sshPort;
    out.push({
      index,
      slug: normaliseRepoUrl(r.url)?.slug ?? null,
      sshPort: pinned ?? POD_SSH_PORT_BASE + position,
      explicit: pinned !== undefined,
    });
  });
  return out;
}

/** `slug → sshPort` for every container entry of the fleet (workspaces have none). */
export function assignSshPorts(
  fleet: Parameters<typeof sshPortAssignments>[0],
): Map<string, number> {
  const m = new Map<string, number>();
  for (const a of sshPortAssignments(fleet))
    if (a.slug !== null) m.set(a.slug, a.sshPort);
  return m;
}

/**
 * The pod's ssh-port LEDGER (stable ports): which port each container
 * entry holds, and every port that was ever released. It lives in the pod
 * record on the host (`pod.sshLedger`), so a member's port is allocated on
 * first sight and kept — inserting or reordering repos in the fleet file
 * moves nobody — and a port a member gave up is never handed to another
 * (a developer's ssh config, a bookmark, a mosh habit still names it).
 */
export interface SshLedger {
  /** `owner/name` → the port its sshd listens on in the developer's pod. */
  assigned: Record<string, number>;
  /** Ports once assigned to an entry that left the pod (or was re-pinned elsewhere): never allocated again. */
  released: number[];
}

export interface SshAllocation {
  /** `slug → sshPort` for every container entry of the fleet. */
  ports: Map<string, number>;
  /** The ledger to record: the assignments plus every port released so far. */
  ledger: SshLedger;
}

/**
 * Allocates the ssh port of every container entry of a POD fleet against the
 * ledger the host holds.
 *
 *   no ledger     the positional default (`sshPortAssignments`) for every
 *                 entry — today's rule, so a pod that has no record yet gets
 *                 the ports it always had, and the result is its first ledger;
 *   a ledger      an entry keeps the port the ledger gives it; `pod.sshPort`
 *                 still pins (and wins); a NEW entry gets the lowest free port
 *                 above `POD_SSH_PORT_BASE` that no entry holds, no pin asks
 *                 for and the ledger never released.
 *
 * Entries that left the file move their port to `released`; removing a repo
 * and adding it back is a new entry with a fresh port. Pure.
 */
export function allocateSshPorts(
  fleet: Parameters<typeof sshPortAssignments>[0],
  prior?: SshLedger | undefined,
): SshAllocation {
  const positional = sshPortAssignments(fleet);
  const ports = new Map<string, number>();
  if (!prior) {
    for (const a of positional)
      if (a.slug !== null) ports.set(a.slug, a.sshPort);
    return {
      ports,
      ledger: { assigned: Object.fromEntries(ports), released: [] },
    };
  }
  const taken = new Set<number>([POD_FRONT_DOOR_PORT, ...prior.released]);
  for (const a of positional) if (a.explicit) taken.add(a.sshPort);
  const fresh: { slug: string }[] = [];
  for (const a of positional) {
    if (a.slug === null) continue;
    if (a.explicit) {
      ports.set(a.slug, a.sshPort);
      continue;
    }
    const held = prior.assigned[a.slug];
    if (held !== undefined && !taken.has(held)) {
      ports.set(a.slug, held);
      taken.add(held);
    } else fresh.push({ slug: a.slug });
  }
  let next = POD_SSH_PORT_BASE + 1;
  for (const f of fresh) {
    while (taken.has(next)) next += 1;
    ports.set(f.slug, next);
    taken.add(next);
  }
  const inUse = new Set(ports.values());
  const released = new Set<number>(prior.released);
  for (const port of Object.values(prior.assigned))
    if (!inUse.has(port)) released.add(port);
  // A port in use again (deliberately pinned back) is no longer released.
  for (const port of inUse) released.delete(port);
  return {
    ports,
    ledger: {
      assigned: Object.fromEntries(ports),
      released: [...released].sort((a, b) => a - b),
    },
  };
}

/** A glob over repository names: `*` any run, `?` one character, everything else literal. */
export function globMatches(glob: string, name: string): boolean {
  const re = new RegExp(
    `^${glob
      .split("")
      .map((c) =>
        c === "*"
          ? ".*"
          : c === "?"
            ? "."
            : c.replace(/[.+^${}()|[\]\\]/g, "\\$&"),
      )
      .join("")}$`,
    "i",
  );
  return re.test(name);
}

const DISCOVER_AUTO_JOIN = ["plan-only", "join"] as const;
/**
 * `discover[]` — a RULE that lists repositories instead of naming them: every
 * repository of `org` carrying `topic` (and not excluded) becomes an entry at
 * read time, with the rule's `ref`, `access`, `devcontainer`, `owner` and
 * `pod`. An explicit `repos[]` entry for the same repository always wins and
 * carries the per-repository overrides. Nothing joins a pod by drifting into
 * a topic: `autoJoin` is `plan-only` (the default — the expansion is shown by
 * `validate`/`plan` and no entry is read or run) until the host owner says
 * `join`. A listing that cannot be read keeps what already joined (never a
 * teardown on a failed listing).
 */
const DiscoverRuleSchema = z
  .object({
    org: z
      .string()
      .regex(
        /^[a-zA-Z0-9]([a-zA-Z0-9-]{0,37}[a-zA-Z0-9])?$/,
        "a GitHub organisation or user login",
      )
      .describe(
        "The GitHub organisation (or user) whose repositories are listed.",
      ),
    topic: z
      .string()
      .regex(
        /^[a-z0-9][a-z0-9-]{0,49}$/,
        "a GitHub topic: lowercase letters, digits and dashes",
      )
      .optional()
      .describe(
        "Only repositories carrying this GitHub topic. Omit to take every repository of `org` (archived ones are never taken) — then `exclude` is how you narrow it.",
      ),
    exclude: z
      .array(z.string().min(1))
      .default([])
      .describe(
        "Repository names (or globs: `*`, `?`) the rule skips. Matched against the bare name and against `owner/name`.",
      ),
    ref: GitRef.optional().describe(
      "The ref every discovered entry is read at. Default: the repository's own default branch.",
    ),
    devcontainer: DevcontainerField,
    access: FleetAccess,
    allow: FleetAllowSchema.optional().describe(
      `${ALLOW_DESCRIPTION} Every discovered entry gets this same grant: write it for a rule only when you would give every repository the rule matches those secrets.`,
    ),
    enabled: z
      .boolean()
      .default(true)
      .describe("`false` expands to disabled entries (listed, never read)."),
    pod: PodMember.optional().describe(
      "Per-member pod settings every discovered entry gets (`start`, `sibling`; a `sshPort` pin makes no sense for a rule and is refused).",
    ),
    owner: z
      .string()
      .regex(
        /^[a-z0-9][a-z0-9-]{0,38}$/,
        "a team slug: lowercase letters, digits and dashes",
      )
      .optional()
      .describe("The team slug every discovered entry carries as its `owner`."),
    autoJoin: z
      .enum(DISCOVER_AUTO_JOIN)
      .default("plan-only")
      .describe(
        "`plan-only` (the default): discovered repositories are shown by `validate`/`plan`/`fleet status` and nothing is read or run for them, so a topic drifting never starts a container. `join`: they are entries of the fleet like any other (the next `fleet sync` brings them into every pod).",
      ),
  })
  .strict()
  .refine((r) => r.pod?.sshPort === undefined, {
    path: ["pod", "sshPort"],
    message:
      "a discover rule cannot pin `pod.sshPort` (it would give every discovered repository one port) — ports follow the pod's ledger; pin one repository with an explicit `repos[]` entry",
  })
  .refine((r) => r.pod?.isolated === undefined, {
    path: ["pod", "isolated"],
    message:
      "a discover rule cannot set `pod.isolated` (every discovered repository would leave the pod's shared namespace) — isolate one repository with an explicit `repos[]` entry",
  });
export type DiscoverRule = z.output<typeof DiscoverRuleSchema>;

/** A name for one of a fleet's `hosts`: a lowercase label. */
const HostName = z
  .string()
  .regex(
    /^[a-z][a-z0-9-]{0,30}$/,
    "a host name is a lowercase label (letters, digits and `-`, starting with a letter)",
  );

/** One placement rule of a multi-host fleet: a host, and the logins it holds (none = everyone not named above). */
const PlaceRule = z
  .object({
    host: HostName.describe("A name from `hosts`."),
    users: z
      .array(z.string().min(1))
      .min(1)
      .optional()
      .describe(
        "GitHub logins held on this host. A rule has `users`, or `team`, or neither: without either the rule is the default (everyone no earlier rule names) and it must be last.",
      ),
    team: z
      .string()
      .regex(
        /^[A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9][A-Za-z0-9._-]*$/,
        "a team is written `org/slug` (the organisation and the team's slug, as in github.com/orgs/<org>/teams/<slug>)",
      )
      .optional()
      .describe(
        'A GitHub team held on this host, `org/slug`: every member of the team is placed here, unless an earlier rule names them. Not with `users`. The members are read once per run with the GitHub App (organisation permission "Members: read", installed on the organisation) before any host is opened; a team that cannot be read refuses the run.',
      ),
  })
  .strict();
type PlaceRule = z.output<typeof PlaceRule>;

/**
 * `integrations[]`: an outside system people reach through the web app with
 * their own account there (its apps, their accounts, its workflows and runs).
 * It is described by one address: the API it answers (docs/integrations.md). Nothing of it runs on this host and no pod receives
 * its credential.
 */
const IntegrationSchema = z
  .object({
    name: z
      .string()
      .regex(/^[a-z0-9][a-z0-9-]{0,31}$/, "a lowercase slug (`tools`)")
      .describe(
        "Its id: in the app's addresses and in the address of the client document its sign-in reads. Changing it asks everyone to connect again.",
      ),
    label: OneLine.min(1)
      .max(80)
      .describe("What the app calls it (`Our tools`)."),
    api: HttpsUrl.describe(
      "Where its API answers, without a slash at the end (`https://tools.example.com/api`). The sign-in is discovered from it, so nothing about OAuth is written here, and it is the only address a person's token is sent to.",
    ),
    scopes: z
      .array(OAuthScope)
      .default([])
      .describe(
        "What a person is asked to allow when they connect it; none by default (the system's own default applies).",
      ),
    manage: z
      .literal(true)
      .optional()
      .describe(
        "Its apps are managed from the web app too (who may use one, its schedules, webhooks and code). The tools server of `gateway.tools` always is; write it for another one that takes those calls.",
      ),
  })
  .strict();
export type Integration = z.output<typeof IntegrationSchema>;

export const FleetSchema = z
  .object({
    version: z
      .literal(FLEET_VERSION)
      .describe("Fleet file format version. Must be `1`."),
    // zod 4 forwards the ONE branch that failed softly, so a malformed ref
    // string gets the ref message and an inline spec with one bad field gets
    // THAT field's issue (factory-engine skill, "union gotchas"). The
    // `error` below fires only when BOTH branches abort — an inline spec
    // missing several required keys — and then names the branch the input's
    // TYPE selects rather than answering "Invalid input".
    host: z
      .union([HostRef, HostSpecSchema], { error: hostUnionError })
      .optional()
      .describe(
        "The host this fleet runs on: a `host.ref` form (a `./` path is relative to the fleet file) or the host spec inline. One of `host` and `hosts`; neither while the HQ has no server yet (`hq setup host` adds the line).",
      ),
    hosts: z
      .record(
        HostName,
        z.union([HostRef, HostSpecSchema], { error: hostUnionError }),
      )
      .optional()
      .describe(
        experimental(
          "Several hosts under one fleet: a name for each host (a `host.ref` form or an inline spec). Every person's pod lives on the one host `place` names for them. Needs `place`; docs/fleet.md.",
        ),
      ),
    place: z
      .array(PlaceRule)
      .optional()
      .describe(
        experimental(
          "Who holds a pod on which of `hosts`, first match wins: a rule with `users` names those GitHub logins, a rule with `team` names a GitHub team (`org/slug`), a rule with neither is the default and is last. Placement is stated, never chosen by load.",
        ),
      ),
    repos: z
      .array(FleetRepoSchema)
      .default([])
      .describe(
        "The repositories whose developer containers this host runs. Each carries its own devcontainer.json at `ref`. With `discover` rules, `repos` may be empty or carry only per-repository overrides (an entry here always wins over the rule's expansion).",
      ),
    discover: z
      .array(DiscoverRuleSchema)
      .optional()
      .describe(
        "Rules that expand to entries at read time: every repository of an organisation with a topic (minus `exclude`), joined only with `autoJoin: join`.",
      ),
    sync: z
      .object({
        schedule: Cron.optional(),
        offboard: z
          .enum(["report", "close", "teardown"])
          .optional()
          .describe(
            "What `fleet sync` does about a pod whose owner is no longer allowed by any entry (left the organisation, removed from `users`). `close` (the default) stops every container of the pod the first run that sees it and on every run after, removing nothing, and says in the summary how long its owner has been unauthorised; being allowed again starts it on the next sync. `report` leaves the pod running and only says how long. `teardown` closes it and removes it after `offboardAfterDays` days (its volumes are kept unless a member opted out), so a person who left does not keep a machine running for good.",
          ),
        offboardAfterDays: z
          .number()
          .int()
          .min(0)
          .max(3650)
          .optional()
          .describe(
            "With `offboard: teardown`: how many days a pod's owner must have been unauthorised, as seen by `fleet sync` runs, before the pod is removed. Default 14. A person who is allowed again before then clears it.",
          ),
        idleReportDays: z
          .number()
          .int()
          .min(1)
          .max(3650)
          .optional()
          .describe(
            "`fleet sync` says in its summary which running pods have had no file written in their workspace for this many days. Report only: nothing is stopped or removed (`sleep` is what stops an idle pod). Absent: not reported. (An ephemeral host, whose state is `ephemeral`, is the one thing with a hard end: `host up --ttl`.)",
          ),
        sleep: SleepSchema.optional().describe(
          "Pods nobody uses go to sleep and wake when somebody comes back. Absent: no pod ever sleeps. A host's own timer looks every minute; `fleet sync` installs it, changes it and, when this is removed, wakes every pod and takes it away. A sleeping pod keeps its volumes, files, name and ssh port. Needs a `pod:` block and a server run by systemd.",
        ),
        concurrency: z
          .number()
          .int()
          .min(1)
          .max(16)
          .optional()
          .describe(
            "How many pods `fleet sync` converges at the same time. Each pod is already under its own lock, so this only bounds the load on the host and on the services every pod asks. Default 4.",
          ),
      })
      .strict()
      .default({})
      .describe("How the host is kept converged with the fleet."),
    pod: PodSchema.optional(),
    policy: PolicySchema.optional().describe(
      "Rules the host owner sets for every repository environment of the fleet (allowed regions, required labels, protected kinds, a stage cap).",
    ),
    agents: AgentsSchema.optional(),
    integrations: z
      .array(IntegrationSchema)
      .default([])
      .describe(
        "The outside systems people connect in the web app, with their own account at each: their apps, accounts and workflows are then used from the app. Each answers the API of docs/integrations.md.",
      ),
    workspace: WorkspaceSchema.optional(),
    agentFiles: z
      .enum(AGENT_FILES_MODES)
      .optional()
      .describe(
        "Which agent files the engine writes and checks in the HQ folder. `pointer` (the default): the HQ folder's own AGENTS.md and skills; the repository's rules file must point at it, and the engine never edits that file. `none`: no agent file is written or checked.",
      ),
  })
  .strict()
  .superRefine((f, ctx) => {
    placementRefinements(f, ctx);
    workspaceRefinements(f, ctx);
    integrationRefinements(f, ctx);
    // A worker is named in two places (`agents.default`, `repos[].agent`) and
    // defined in one (`agents.workers`): a name nothing defines is refused
    // here, so `fleet run` never meets one.
    const workers = f.agents ? Object.keys(f.agents.workers) : [];
    const known = workers.map((w) => `\`${w}\``).join(", ");
    if (f.agents && !workers.includes(f.agents.default))
      ctx.addIssue({
        code: "custom",
        path: ["agents", "default"],
        message: `\`${f.agents.default}\` is not one of \`agents.workers\` (${known})`,
      });
    f.repos.forEach((r, i) => {
      if (r.agent === undefined) return;
      if (!f.agents)
        ctx.addIssue({
          code: "custom",
          path: ["repos", i, "agent"],
          message:
            "`repos[].agent` names a worker of a top-level `agents:` block, and this file has none (docs/fleet.md)",
        });
      else if (!workers.includes(r.agent))
        ctx.addIssue({
          code: "custom",
          path: ["repos", i, "agent"],
          message: `\`${r.agent}\` is not one of \`agents.workers\` (${known})`,
        });
    });
    if (f.hosts && !f.pod)
      ctx.addIssue({
        code: "custom",
        path: ["hosts"],
        message:
          "several hosts need a `pod:` block: a person's pod is what a placement rule puts on a host",
      });
    if (f.repos.length === 0 && (f.discover?.length ?? 0) === 0)
      ctx.addIssue({
        code: "custom",
        path: ["repos"],
        message:
          "the fleet lists no repository — add a `repos[]` entry or a `discover` rule",
      });
    // One entry per repository: two entries for the same repo at different
    // refs would be two different container configs for one compose
    // project, and the last one read would win silently.
    const seen = new Map<string, number>();
    f.repos.forEach((r, i) => {
      const id = normaliseRepoUrl(r.url);
      if (!id) return; // RepoUrl already refused it
      const prev = seen.get(id.slug);
      if (prev !== undefined)
        ctx.addIssue({
          code: "custom",
          path: ["repos", i, "url"],
          message: `\`${id.slug}\` is already listed at repos[${prev}] — one entry per repository`,
        });
      else seen.set(id.slug, i);

      // The Tailscale device template has no port context in a fleet (the
      // ports come from the repo's devcontainer.json), so only the simple
      // placeholders resolve. The shared devcontainer validation handles
      // the repository-specific configuration.
      const ts = r.access.tailscale;
      if (ts) {
        const bad = unresolvablePlaceholders(ts.hostname, {
          portNames: new Set(),
          allowBarePort: false,
          allowHostname: false,
        });
        if (bad.length)
          ctx.addIssue({
            code: "custom",
            path: ["repos", i, "access", "tailscale", "hostname"],
            message: `unknown placeholder(s) ${bad.join(", ")}`,
          });
        if (ts.hostname.includes("."))
          ctx.addIssue({
            code: "custom",
            path: ["repos", i, "access", "tailscale", "hostname"],
            message: "a Tailscale device name is a single label",
          });
      }
    });

    // Every pod knob needs the pod: `devcontainer: false` and `pod.sshPort`
    // mean nothing in the single-container shape, and a silently ignored
    // field is how a workspace entry would become "no container, no clone".
    if (!f.pod) {
      (f.discover ?? []).forEach((r, i) => {
        if (isWorkspaceEntry(r))
          ctx.addIssue({
            code: "custom",
            path: ["discover", i, "devcontainer"],
            message:
              "`devcontainer: false` (or `pod.start: clone`) is a workspace entry of a developer's POD — add a top-level `pod:` block (docs/fleet.md), or leave the dev-container file in place",
          });
        if (r.pod)
          ctx.addIssue({
            code: "custom",
            path: ["discover", i, "pod"],
            message:
              "`discover[].pod` needs a top-level `pod:` block — without one every developer holds a single container per repo, on `:22`",
          });
      });
      f.repos.forEach((r, i) => {
        if (isWorkspaceEntry(r))
          ctx.addIssue({
            code: "custom",
            path: ["repos", i, "devcontainer"],
            message:
              "`devcontainer: false` is a workspace entry of a developer's POD — add a top-level `pod:` block (docs/fleet.md), or give the repo a dev-container file",
          });
        if (r.pod)
          ctx.addIssue({
            code: "custom",
            path: ["repos", i, "pod"],
            message:
              "`repos[].pod` needs a top-level `pod:` block — without one every developer holds a single container per repo, on `:22`",
          });
      });
      return;
    }
    podRefinements(f as Fleet & { pod: FleetPod }, ctx);
  });

/** One entry per name, and one host per entry: the token its MCP address's issuer gives goes to that host and no other. */
function integrationRefinements(
  f: { integrations: readonly Integration[] },
  ctx: z.RefinementCtx,
): void {
  const seen = new Set<string>();
  f.integrations.forEach((x, i) => {
    const refuse = (field: string, message: string) =>
      ctx.addIssue({
        code: "custom",
        path: ["integrations", i, field],
        message,
      });
    if (seen.has(x.name)) refuse("name", `\`${x.name}\` is listed twice`);
    seen.add(x.name);
    if (!URL.canParse(x.api)) return; // HttpsUrl already refused it
    if (new URL(x.api).search || x.api.endsWith("/"))
      refuse("api", "an address without a query and without a `/` at the end");
  });
}

/** `workspace.paths` names members of this file: a key no entry has is a typo, unless a `discover` rule may supply it. */
function workspaceRefinements(
  f: {
    repos: readonly { url: string }[];
    discover?: unknown[] | undefined;
    workspace?: { paths?: Record<string, string> | undefined } | undefined;
  },
  ctx: z.RefinementCtx,
): void {
  const paths = f.workspace?.paths;
  if (!paths || (f.discover?.length ?? 0) > 0) return;
  const names = f.repos.map((r) => memberName(r.url));
  for (const key of Object.keys(paths))
    if (!names.includes(key))
      ctx.addIssue({
        code: "custom",
        path: ["workspace", "paths", key],
        message: `\`${key}\` is not the member name of any entry (${names.map((n) => `\`${n}\``).join(", ")})`,
      });
}

/** The host-selection checks: one `host`, or `hosts` with the `place` rules that cover them. */
function placementRefinements(
  f: {
    host?: unknown;
    hosts?: Record<string, unknown> | undefined;
    place?: PlaceRule[] | undefined;
  },
  ctx: z.RefinementCtx,
): void {
  const multi = f.hosts !== undefined;
  if (f.host !== undefined && multi)
    ctx.addIssue({
      code: "custom",
      path: ["hosts"],
      message:
        "a fleet has `host` or `hosts`, not both (`host: X` is the same as one host and no `place`)",
    });
  if (!multi) {
    if (f.place)
      ctx.addIssue({
        code: "custom",
        path: ["place"],
        message: "`place` needs `hosts`",
      });
    return;
  }
  const names = Object.keys(f.hosts!);
  if (names.length === 0)
    ctx.addIssue({
      code: "custom",
      path: ["hosts"],
      message: "`hosts` names no host",
    });
  const rules = f.place ?? [];
  if (rules.length === 0)
    ctx.addIssue({
      code: "custom",
      path: ["place"],
      message:
        "`hosts` needs `place`: a rule for who holds a pod on which host",
    });
  const used = new Set<string>();
  rules.forEach((r, i) => {
    used.add(r.host);
    if (!names.includes(r.host))
      ctx.addIssue({
        code: "custom",
        path: ["place", i, "host"],
        message: `\`${r.host}\` is not one of \`hosts\` (${names.join(", ")})`,
      });
    if (r.users !== undefined && r.team !== undefined)
      ctx.addIssue({
        code: "custom",
        path: ["place", i],
        message:
          "a `place` rule has `users` or `team`, not both: write two rules (the first match wins)",
      });
    if (r.users === undefined && r.team === undefined && i !== rules.length - 1)
      ctx.addIssue({
        code: "custom",
        path: ["place", i],
        message:
          "a rule without `users` is the default for everyone not named above, so it is the last rule",
      });
  });
  for (const n of names)
    if (!used.has(n))
      ctx.addIssue({
        code: "custom",
        path: ["hosts", n],
        message: `host \`${n}\` is named by no \`place\` rule — nobody would hold a pod on it`,
      });
}

/** The pod-shape checks, only when `pod:` is present. */
function podRefinements(
  f: Fleet & { pod: FleetPod },
  ctx: z.RefinementCtx,
): void {
  // Two members on one ssh port would be two sshds binding one port of one
  // network namespace — the second never starts. Positional defaults and
  // explicit pins share one space, so a pin at 2201 beside the first
  // container entry's default collides.
  const byPort = new Map<number, SshPortAssignment>();
  for (const a of sshPortAssignments(f)) {
    const prev = byPort.get(a.sshPort);
    if (prev)
      ctx.addIssue({
        code: "custom",
        path: ["repos", a.index, "pod", "sshPort"],
        message: `ssh port ${a.sshPort} is already repos[${prev.index}]'s${prev.explicit ? "" : " (its positional default)"} — every member of a pod has its own sshd port`,
      });
    else byPort.set(a.sshPort, a);
  }

  // The pod's templates: the apex is ONE name for the whole pod, so
  // `{repo}` would make it a different name per member — the exact thing a
  // pod is not. Same placeholder rules as the devcontainer templates
  // (`{user}` so two developers never claim one name).
  const templateCtx = {
    portNames: new Set<string>(),
    allowBarePort: false,
    allowHostname: false,
  };
  const memberScope = f.pod.hostnames.portScope === "member";
  for (const key of ["default", "port"] as const) {
    const t = f.pod.hostnames[key];
    const p = ["pod", "hostnames", key];
    if (!t.endsWith(".{zone}"))
      ctx.addIssue({
        code: "custom",
        path: p,
        message:
          "hostname templates must end in `.{zone}` so the zone check means something",
      });
    if (!t.includes("{user}"))
      ctx.addIssue({
        code: "custom",
        path: p,
        message: `\`pod.hostnames.${key}\` must contain \`{user}\` — every developer gets their own pod`,
      });
    if (t.includes("{repo}") && !(key === "port" && memberScope))
      ctx.addIssue({
        code: "custom",
        path: p,
        message:
          key === "port"
            ? "`pod.hostnames.port` must not contain `{repo}` while `portScope` is `shared` — the pod's names are ONE developer's, shared by every member; set `pod.hostnames.portScope: member` to name ports per repo"
            : `\`pod.hostnames.${key}\` must not contain \`{repo}\` — the pod's names are ONE developer's, shared by every member (the selected repo answers)`,
      });
    const bad = unresolvablePlaceholders(t, {
      ...templateCtx,
      allowBarePort: key === "port",
    });
    if (bad.length)
      ctx.addIssue({
        code: "custom",
        path: p,
        message: `unknown placeholder(s) ${bad.join(", ")}`,
      });
  }
  if (!f.pod.hostnames.port.includes("{port}"))
    ctx.addIssue({
      code: "custom",
      path: ["pod", "hostnames", "port"],
      message:
        "`pod.hostnames.port` must contain `{port}` — it names every other public port of the selected member",
    });

  const device = f.pod.tailscale.hostname;
  const badDevice = unresolvablePlaceholders(device, templateCtx);
  if (badDevice.length)
    ctx.addIssue({
      code: "custom",
      path: ["pod", "tailscale", "hostname"],
      message: `unknown placeholder(s) ${badDevice.join(", ")}`,
    });
  if (device.includes("{repo}"))
    ctx.addIssue({
      code: "custom",
      path: ["pod", "tailscale", "hostname"],
      message:
        "`pod.tailscale.hostname` must not contain `{repo}` — the pod has ONE device for every member",
    });
  if (!device.includes("{user}"))
    ctx.addIssue({
      code: "custom",
      path: ["pod", "tailscale", "hostname"],
      message:
        "`pod.tailscale.hostname` must contain `{user}` — one device per developer's pod",
    });
  if (device.includes("."))
    ctx.addIssue({
      code: "custom",
      path: ["pod", "tailscale", "hostname"],
      message: "a Tailscale device name is a single label",
    });

  // Membership modes. `start` is a container-entry setting: a
  // workspace entry (`devcontainer: false`) has no container to start.
  f.repos.forEach((r, i) => {
    if (
      r.pod?.start !== undefined &&
      r.pod.start !== "auto" &&
      r.devcontainer === false
    )
      ctx.addIssue({
        code: "custom",
        path: ["repos", i, "pod", "start"],
        message: `\`pod.start: ${r.pod.start}\` is for an entry with a dev-container file — \`devcontainer: false\` is already a workspace clone`,
      });
  });
  // `pod.isolated` (own network namespace): a container entry that is always
  // on, never the pod's selection. A workspace has no container, an
  // on-demand entry is started by `select` (which moves the shared front
  // door an isolated member does not sit behind), and the default is what a
  // fresh pod shows on its apex.
  const defaultSlug =
    f.pod.default !== undefined
      ? normaliseRepoUrl(f.pod.default)?.slug
      : undefined;
  f.repos.forEach((r, i) => {
    if (!isIsolatedEntry(r)) return;
    if (isWorkspaceEntry(r))
      ctx.addIssue({
        code: "custom",
        path: ["repos", i, "pod", "isolated"],
        message:
          "`pod.isolated` is for a container entry — a workspace entry (`devcontainer: false` or `pod.start: clone`) has no container to isolate",
      });
    else if (isOnDemandEntry(r))
      ctx.addIssue({
        code: "custom",
        path: ["repos", i, "pod", "isolated"],
        message:
          "`pod.isolated` cannot be `pod.start: on-demand` — `select` moves the pod's shared front door, which an isolated member is not behind; make it an always-on (`auto`) entry",
      });
    if (
      defaultSlug !== undefined &&
      normaliseRepoUrl(r.url)?.slug === defaultSlug
    )
      ctx.addIssue({
        code: "custom",
        path: ["pod", "default"],
        message: `\`pod.default\` names \`${defaultSlug}\`, an isolated member (\`pod.isolated: true\`) — the apex and \`:22\` reach a member of the pod's shared namespace; name another entry`,
      });
  });
  if (
    f.repos.some(isIsolatedEntry) &&
    !f.repos.some(
      (r) =>
        r.enabled &&
        !isIsolatedEntry(r) &&
        !isWorkspaceEntry(r) &&
        r.devcontainer !== false,
    ) &&
    (f.discover ?? []).length === 0
  )
    ctx.addIssue({
      code: "custom",
      path: ["repos"],
      message:
        "every enabled container entry is `pod.isolated` — the pod's apex and `:22` front door need at least one member in the shared namespace (leave one entry without `isolated`)",
    });
  if (f.pod.maxMembers !== undefined) {
    const running = f.repos.flatMap((r, i) =>
      r.enabled &&
      !isWorkspaceEntry(r) &&
      !isOnDemandEntry(r) &&
      r.devcontainer !== false
        ? [normaliseRepoUrl(r.url)?.slug ?? `repos[${i}]`]
        : [],
    );
    if (running.length > f.pod.maxMembers)
      ctx.addIssue({
        code: "custom",
        path: ["pod", "maxMembers"],
        message: `\`pod.maxMembers: ${f.pod.maxMembers}\` but ${running.length} entries always run in a pod [${running.join(", ")}] — mark some \`pod.start: on-demand\` (or \`clone\`), or raise the limit`,
      });
  }

  // `pod.default` names what a fresh pod shows first: a CONTAINER entry of
  // this file. A workspace has no routes to show, and a repo not listed
  // here is not in the pod at all.
  if (f.pod.default !== undefined) {
    const want = normaliseRepoUrl(f.pod.default)?.slug;
    const entry = f.repos.find((r) => normaliseRepoUrl(r.url)?.slug === want);
    const wantOwner = want?.split("/")[0]?.toLowerCase();
    // A default a `discover` rule may supply is checked once the rules have
    // expanded (the read re-validates the expanded fleet).
    const ruleMayName =
      !entry &&
      (f.discover ?? []).some((d) => d.org.toLowerCase() === wantOwner);
    if (!entry && ruleMayName) {
      // deferred to the expansion
    } else if (!entry)
      ctx.addIssue({
        code: "custom",
        path: ["pod", "default"],
        message: `\`pod.default\` names \`${want ?? f.pod.default}\`, which is not listed in \`repos\` — it must be one of this fleet's container entries`,
      });
    else if (isWorkspaceEntry(entry))
      ctx.addIssue({
        code: "custom",
        path: ["pod", "default"],
        message: `\`pod.default\` names \`${want}\`, a workspace entry (\`${entry.devcontainer === false ? "devcontainer: false" : "pod.start: clone"}\`) — a workspace has no container to show; name a container entry`,
      });
    else if (isOnDemandEntry(entry))
      ctx.addIssue({
        code: "custom",
        path: ["pod", "default"],
        message: `\`pod.default\` names \`${want}\`, an \`on-demand\` entry — a fresh pod shows its default before anyone selects anything, so the default must be an always-on (\`auto\`) entry`,
      });
  }
}

export type Fleet = z.output<typeof FleetSchema>;
export type FleetRepo = z.output<typeof FleetRepoSchema>;
/** The `pod:` block with every default filled — what `FleetRead.pod` carries. */
export type FleetPod = z.output<typeof PodSchema>;

/**
 * Per-entry `access.tailscale` in a POD fleet is ignored — the pod has ONE
 * device, `pod.tailscale.hostname` — and says so as a WARNING through
 * `validate`, not a schema refusal: a fleet that adds `pod:` to entries
 * written for the single-container shape must still load. Pure; the
 * offline and online validate paths both call it, so the fleet file's
 * "zero warnings" holds in both.
 */
export function podFleetWarnings(fleet: Fleet): string[] {
  const pod = fleet.pod;
  if (!pod) return [];
  const warnings: string[] = [];
  if (!pod.limits?.memory)
    warnings.push(
      "`pod.limits.memory` is not set: no member has a memory ceiling, so one runaway build can take the whole server, and every other developer's pod, down; name a size such as `memory: 3g`",
    );
  fleet.repos.forEach((r, i) => {
    if (r.access.tailscale)
      warnings.push(
        `repos[${i}] (${normaliseRepoUrl(r.url)?.slug ?? r.url}): \`access.tailscale\` is ignored in a pod fleet — the pod has ONE tailnet device, \`pod.tailscale.hostname\` (\`${pod.tailscale.hostname}\`); remove the block`,
      );
  });
  return warnings;
}

/**
 * Whether the parsed YAML is a fleet file. `null` means it is not a supported
 * fleet format.
 */
export type ConfigFileKind = "fleet";
export function detectFileKind(raw: unknown): ConfigFileKind | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw))
    return null;
  const v = (raw as { version?: unknown }).version;
  return v === FLEET_VERSION ? "fleet" : null;
}
