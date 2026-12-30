import { FLEET_FILE } from "./fleet/fleet-file.js";
import { ENGINE_VERSION } from "./engine-range.js";
import type { VerbContext, VerbHandler } from "./verb-io.js";

/**
 * The engine's verbs, ONE table: each entry is keyed by its verb path (`host up`,
 * `secrets inbox open`) and says what it does in one line, what `help` prints
 * for it, the flags it takes (in the shape `node:util` `parseArgs` takes, so the
 * CLI refuses any other flag) and where its handler is. The handler is loaded
 * when the verb runs: `help` and `version` read this file and nothing heavier.
 *
 * `help` prints every entry's usage in this order (a block shared by several
 * verbs once). The CLI's own header comment, the docs check and the check of
 * every caller's flags read this table; nothing else lists the verbs.
 */

interface VerbOption {
  type: "string" | "boolean";
  multiple?: boolean;
  short?: string;
}

export interface VerbSpec {
  /** One line. */
  summary: string;
  /** The usage blocks `help` prints for the verb (each its first line and its description). */
  usage: readonly string[];
  /** Every flag the verb reads; any other is refused. */
  options: Readonly<Record<string, VerbOption>>;
  /** The handler, loaded on demand. */
  load: () => Promise<VerbHandler>;
}

/** Error lines for a group named without one of its verbs (`setup`, `ci`); a group not here is an unknown verb. */
export const GROUP_ERRORS: Readonly<Record<string, string>> = {
  team: "team takes one of: `hq team list`, `hq team add <login>` or `hq team remove <login>`",
  setup:
    "setup takes one of: `hq setup repo`, `hq setup fleet --repo <owner/name>`, `hq setup host --profile <name> --host <id>`, `hq setup github-app --host <id> [--org <organisation>]`, `hq setup app link|accept --host <id> --purpose <purpose> --repository <owner/name>`, `hq setup plan --host <id> [--json]` or `hq setup tailnet-policy --host <id> [--ports <a-b>] [--check]` (several teams: `hq setup tailnet-policy <fleet file> --against <other fleet file>`)",
  "setup app":
    "setup app needs `link` or `accept` (sealed code on stdin), --host <id>, --purpose <purpose> and --repository <owner/name> [--org <organisation>] [--name <app name>] [--page <https url>]",
  state:
    "state takes one of: `hq state key --out <file>`, `hq state export --host <id> --recipient <age1…> --out <file>`, `hq state import --host <id> --in <file> --identity <file>` or `hq state move --host <id> --to <backend>`",
  ci: "ci takes one verb: `hq ci audit` (see `hq help`)",
  egress:
    "egress takes one verb: `hq egress hosts --host <id>` (see `hq help`)",
  sandbox:
    "sandbox takes one of: `hq sandbox setup [--fleet <file>] [--platform claude-code|codex|antigravity|github-actions] [--out <file>]` or `hq sandbox pointers --dir <folder>` (see `hq help`)",
  features:
    "features takes one of: `hq features list [--json]` or `hq features build --devcontainer <file> --host <id> [--tag <ref>] [--from <image>]` (see `hq help`)",
  devcontainer:
    "devcontainer takes one verb: `hq devcontainer build [<dir or file>] [--host <id>] [--tag <ref>] [--from <image>] [--push] [--print]` (see `hq help`)",
  standard:
    "standard takes one verb: `hq standard check|sync|new|adopt` (see `hq help`)",
  "secrets inbox": "secrets inbox needs open --host <id> or accept --host <id>",
  "infra secrets":
    "infra secrets set <NAME> --config … --stage … (value on stdin)",
  "infra worker": "infra worker inspect --config … --stage …",
  replicator:
    "replicator takes one of: `hq replicator export`, `hq replicator check`, `hq replicator notes`, `hq replicator publish` (see `hq help`)",
};

const V_VALIDATE = `  validate [${FLEET_FILE}|devcontainer.json] [--host <ref>] [--offline] [--json]
                                                   a fleet file (docs/fleet.md), or a
                                                   .devcontainer/devcontainer.json (its host is --host's)`;
const V_VALIDATE_AGAINST = `  validate [${FLEET_FILE}] --against <other ${FLEET_FILE}>... [--json]
                                                   two or more teams on one cloud account, tailnet or zone: reads the
                                                   fleet files (and the host specs they name, no repository from GitHub)
                                                   and refuses what they cannot share, naming both files and the field
                                                   of each: the pod project, the tailnet device, public names, the state
                                                   stack, host names and the gateway cluster prefix and key (exit 1 on
                                                   a clash; --against repeats, every pair is compared)`;
const V_VALIDATE_SIBLINGS = `  validate [${FLEET_FILE}] --siblings [--workspace-root <dir>] [--host <ref>] [--json]
                                                   the same fleet check, each repository's dev-container file read from
                                                   its checkout (next to the fleet file, ../<name>, unless the layout says another place) instead of from GitHub:
                                                   the check for a change that spans repositories; one not checked out
                                                   is an error that names it (fleet clone fetches it)`;
const PLAN = `  plan [${FLEET_FILE}|devcontainer.json] --user <login> [--host <ref>] [--entry <owner/name>] [--offline] [--json]
                                                   a devcontainer.json: the developer's container;
                                                   a POD fleet: the developer's pod (members, ssh ports, workspaces,
                                                   the selection, the union of hostnames, the summed hostRequirements)
                                                   — read online; --offline prints the outline with a note`;
const PLAN_HOST = `  plan host <id>                                   gated preview of the host stack (no apply)`;
const PLAN_HOST_PODS = `  plan host <id> --pods <n> [--fleet ${FLEET_FILE}]  what n pods of the fleet's shape need against the host's
                                                   memory and its \`pods\` limits (nothing is planned)`;
const HOST_UP = `  host up|converge --host <id> [--fleet ${FLEET_FILE}] [--sysbox]
                                                   a host with a \`gateway:\` block admits the people who can
                                                   push any repository of the fleet (default ./${FLEET_FILE})
  host up --host <id> [--ttl <dur>]                a host that is this machine with an ephemeral state (a CI job on a
                                                   hosted runner): a timer on the machine stops its containers at
                                                   --ttl (45s, 90m, 2h, 1d; default 4h) even when the job is killed`;
const HOST_DIAGNOSTICS = `  host diagnostics --host <id>                  read-only Tunnel/Traefik/gateway logs`;
const HOST_TRUST = `  host trust --host <id> [--fingerprint SHA256:…]
                                                   record the host's ssh host key in place of the recorded one
                                                   (after a rebuild; a changed key is refused until then)`;
const HOST_IMAGES = `  host images --host <id>                       build the host's images on this machine, when it names them
                                                   under localhost/ (image.namespace: localhost/hq)`;
const GATEWAY_BACKUP = `  gateway backup --host <id> [--file <archive.tar.gz>]
                                                   the gateway's data (its workspaces, boards and sign-ins), read off
                                                   the host with the gateway stopped for the copy, into a new 0600 file
                                                   (default gateway-<id>-<time>.tar.gz here)`;
const GATEWAY_RESTORE = `  gateway restore --host <id> --file <archive.tar.gz> [--replace]
                                                   the archive in place of the host's gateway data, then the gateway
                                                   started again; refused when that gateway already holds data, unless
                                                   --replace, which first saves what it replaces beside the archive`;
const HOST_MOVE = `  host move --from <id> --to <id> [--fleet ${FLEET_FILE}] [--without-docker-data] (--yes | --dry-run) [--json]
                                                   the pods and the gateway of one host on another: the stored
                                                   credentials the target needs, the gateway's data and each pod's volumes
                                                   (repo-data, postgres-data, docker-data) streamed over, then the pods
                                                   provisioned there from the same fleet file. Stops the source, never
                                                   deletes on it; resumes where a run stopped; prints the DNS records,
                                                   the GitHub App callback and the new \`hq login --server\`
  host move --from <id> --to <id> --unfreeze --yes  start the source's containers again (going back)`;
const FEATURES_LIST = `  features list [--json]                        the Dev Container Features the engine ships (images/features), with their versions and options`;
const FEATURES_BUILD = `  features build --devcontainer <file> --host <id> [--tag <ref>] [--from <image>]
  features build --devcontainer <file> --print [--host <id>] [--tag <ref>] [--from <image>]
                                                   build, on this machine, the image of the Features the file asks for:
                                                   the slim base (or --from) plus those Features and no others;
                                                   --print prints the Dockerfile and builds nothing`;
const DEVCONTAINER_BUILD = `  devcontainer build [<dir or file>] [--host <id>] [--tag <ref>] [--from <image>] [--push] [--print]
                                                   build, on this machine, the image a pod runs for a repository whose
                                                   dev-container file was written for an editor: its own image (its
                                                   Dockerfile, its Features), then what a pod needs in it, copied from the
                                                   host's base image (or --from). --push sends it to its registry; --print
                                                   prints the second step's Dockerfile and builds nothing`;
const SANDBOX_SETUP = `  sandbox setup [--fleet ${FLEET_FILE}] [--workspace-root <dir>] [--platform claude-code|codex|antigravity|github-actions] [--out <file>] [--json] [--pins]
                                                   the setup script of a sandbox with no container runtime: the fleet's
                                                   repositories cloned, the Features' install scripts run, Postgres from the
                                                   package archive, each env file and the lifecycle hooks, as ONE idempotent
                                                   script (stdout, or --out); where it goes on each platform and what it
                                                   does not do are printed beside it, with the hosts the environment has to
                                                   allow and the secrets its platform holds, and no platform's settings are
                                                   written; --platform antigravity with --out writes .agents/environment.json;
                                                   --pins prints the images the services run, which the script asks for`;
const SANDBOX_POINTERS = `  sandbox pointers --dir <folder> [--fleet ${FLEET_FILE}] [--dry-run] [--json]
                                                   the pointer files of the folder a session starts in when it holds
                                                   several repositories (AGENTS.md, CLAUDE.md, .claude/settings.json,
                                                   .claude/skills, .gemini/settings.json): each tool is pointed at the
                                                   HQ's rules, skills and hooks; a person's own file is never written over`;
const EGRESS_HOSTS = `  egress hosts --host <id> [--fleet ${FLEET_FILE}] [--devcontainer <file>] [--json]
                                                   every host name the host needs to reach, one per line for an
                                                   allowlist: the image sources (images/sources.json), the registries
                                                   of its images, the fleet's repositories, the gateway's, the pods'
                                                   and the engine's (--json: why each is there); --devcontainer limits the image
                                                   downloads to the Features that file asks for`;
const HOST_COST = `  host cost --host <id> [--json]                what the host's machine may cost in a month (the rate for its
                                                   place/size in budget.hourlyUsd × 730 hours, plus its disk at
                                                   budget.diskUsdPerGbMonth) against budget.monthlyUsd; exit 1 over it`;
const HOST_DOWN = `  host down --host <id> (--yes | --dry-run)  destroys the host; --dry-run lists the steps
                                                   (a server of your own stays: what \`host up\` started on it is stopped)`;
const TAILNET_CLEANUP = `  tailnet cleanup --host <id> --names <name,...>  exact operator-selected registrations only`;
const C_PROVISION = `  container provision --host <id> --user <login> [--repo ${FLEET_FILE}] [--entry <owner/name>] [--from-checkpoint <id>]
                                                   --from-checkpoint: start the container (a pod: the checkpoint's member)
                                                   from one of the user's checkpoints: its image changes, its clone and
                                                   its database; refused where that container or a volume of it exists`;
const C_CHECKPOINT = `  container checkpoint --host <id> --user <login> --repo ${FLEET_FILE} [--entry <owner/name>]
                                                   a checkpoint of one container (a pod: --entry's member, else the selected
                                                   one), kept in the host's state home: what it changed in its image
                                                   (an image commit), its clone and its database, in the gateway backup's
                                                   format; the container is stopped for the copy and started again; at most
                                                   5 per person (delete one first)
  container checkpoint list --host <id> --user <login> [--json]
                                                   the user's checkpoints in the host's state home
  container checkpoint delete --host <id> --user <login> --id <checkpoint>
                                                   remove one of them`;
const C_ACCESS_CHECK = `  container access-check --host <id> --user <login> [--repo ${FLEET_FILE}] [--entry <owner/name>]
                                                   read-only broker preflight; does not change the pod`;
const C_SYNC = `  container sync --host <id> --user <login> [--repo ${FLEET_FILE}] [--entry <owner/name>] [--branch <name>]`;
const C_TEARDOWN = `  container teardown|purge --host <id> --user <login> [--repo ${FLEET_FILE}] [--entry <owner/name>] [--by <admin>] [--dry-run]`;
const C_SELECT = `  container select --host <id> --user <login> --repo ${FLEET_FILE} --entry <owner/name>`;
const C_SHELL = `  container shell --host <id> --user <login> --repo ${FLEET_FILE} [--entry <owner/name>] [-- <command…>]
                                                   a login shell in the container, on a host that is this machine
                                                   (docker exec as the repo's user, in the clone; the pod's selected
                                                   member without --entry)`;
const C_CACHE_PRUNE = `  container cache prune --host <id> [--json]
                                                   remove the host's package-manager cache volumes that no
                                                   container uses (speed only: the next install refills one)`;
const POD_RUN = `  pod run --host <id> --user <login> [--repo ${FLEET_FILE}] [--entry <owner/name>] [--dir <folder>] [--env NAME|PREFIX_*]…
          [--install] [--download <glob>]… [--junit <glob>]… [--keep] [--allow-large] [--allow-deletions] [--json] -- <command…>
                                                   send this machine's work tree (what git lists: uncommitted and untracked
                                                   files too) into a folder of its own in the pod, run the command there under
                                                   the pod's run lock, stream its output and exit with its exit code; the
                                                   pod's clone is never written. The folder has no node_modules and no .git:
                                                   --install first runs the member's updateContentCommand there. Variables pass
                                                   by name (CI, NODE_OPTIONS, --env), never as an argument; --download/--junit
                                                   bring files back to .hq/runs/<id>/, JUnit counted here; the record is
                                                   .hq/runs/<id>.json. Ctrl-C stops the run in the pod too`;
const POD_RUN_PLAN = `  pod run --plan [--dir <folder>] [--env NAME]… [--json]
                                                   the files pod run would send and whether the size and deletion guards
                                                   let it; sends nothing`;
const POD_RUNS = `  pod runs [--run <id>] [--json]                   the runs recorded in .hq/runs, newest first (one with --run)`;
const POD_SLEEP = `  pod sleep|wake --host <id> --user <login> [--repo ${FLEET_FILE}] [--json]
                                                   put your pod to sleep now, or start one that sleeps; nothing is
                                                   removed either way, and only where the fleet sets sync.sleep`;
const POD_STORAGE = `  pod storage remove <repository> --host <id> --user <login> [--confirm "remove <repository>"] [--repo ${FLEET_FILE}] [--json]
                                                   delete the volumes a repository left in your pod when it was taken
                                                   out of the fleet (its files and databases); without --confirm it
                                                   lists them and changes nothing; refused for one still in the fleet`;
const POD_KEEP = `  pod keep-awake --host <id> --user <login> [--for 4h] [--repo ${FLEET_FILE}] [--json]
                                                   your pod does not sleep until then (at most 7d); --for 0 ends it`;
const F_SLEEP = `  fleet sleep --host <id> [--json]                 which pods sleep, when each was last in use and by what, when it
                                                   goes to sleep if nothing uses it, and the last lines of the host's
                                                   log about it; reads only`;
const HOST_WAKE = `  host wake --host <id>                        start a server that stopped itself because every pod on it slept
                                                   (sync.sleep.stopServer), and wait until it answers`;
const C_NOTE = `                                             (--repo: a devcontainer.json or a fleet file — then
                                              --entry names the fleet entry; --by: offboarding, as an org admin)`;
const POD_HEADER = `  On a fleet with a \`pod:\` block (the developer's POD), the container verbs act on the WHOLE pod:`;
const POD_PROVISION = `    container provision --host <id> --user <login> --repo ${FLEET_FILE} [--entry <owner/name>]
                                                   every enabled repo the user may hold; --entry is the member to
                                                    SELECT (the apex + :22), not a filter; a single container
                                                    found under the pod's name REFUSES (remove
                                                   it manually first)`;
const POD_SELECT = `    container select --host <id> --user <login> --repo ${FLEET_FILE} --entry <owner/name>
                                                   move the apex and :22 to that member (--entry required; every
                                                   member keeps running)`;
const POD_SYNC = `    container sync --host <id> --user <login> --repo ${FLEET_FILE} [--entry <owner/name>] [--branch <name>]
                                                   one member with --entry, every member without`;
const POD_TEARDOWN = `    container teardown|purge --host <id> --user <login> --repo ${FLEET_FILE} [--by <admin>]
                                                   the whole pod (--entry refused: remove the repo from the fleet and
                                                   run fleet sync); purge alone removes volumes`;
const R_EXPORT = `  replicator export --rev <tag|commit> --tag <tag> --owner <login> [--owner-name <name>] --api-origin <https origin> [--value <key>=<literal>]… [--manifest <file>] --out <dir>
                                                   the public copy of a release for one owner, built from the revision with git
                                                   (never the working tree): the manifest classifies every tracked file, an
                                                   identity of this repository becomes the owner's; prints the tree's hash`;
const R_CHECK = `  replicator check <dir> [--source <repo>] [--target-owner <login>] [--allow-value <literal>]… [--manifest <file>] [--run [--keep-going] [--checked-tree <id>]] [--write-tree <file>] [--all] [--json <file>]
                                                   the leak gate: refuses a copy that names this repository's own identities,
                                                   carries a credential, points at a path it lacks or leaves a file of this
                                                   deployment in; --allow-value lifts exactly one literal the target declares
                                                   (a domain, a project), for this copy only; --run then runs the copy's own checks,
                                                   unless --checked-tree is the id --write-tree wrote for this very tree`;
const R_NOTES = `  replicator notes --tag <tag> [--rev <commit>] [--owner <login>] [--allow-value <literal>]… [--manifest <file>] --out <file>
                                                   the release notes of a tag: the conventional subjects since the previous release,
                                                   each checked, a subject that names an identity dropped`;
const R_PUBLISH = `  replicator publish --dir <export> --tag <tag> --remote <url> [--mode push|branch] [--notes <file>] [--owner <login>] [--allow-value <literal>]… [--manifest <file>] [--dry-run]
                                                   one release commit (and the tag) on the target repository's main, or on
                                                   upgrade/<tag> with --mode branch; a tag already published is left alone;
                                                   the token is CN_PUBLISH_TOKEN, read by a credential helper, never an argument`;
const CI_AUDIT = `  ci audit [--workflow ci.yml[,…]] [--runs <n>] [--repo <owner/name>] [--branch <name>] [--event <name>] [--fixture <file>] [--json]
                                                   where a CI job's time goes, at p50 and p95: waiting, setup and running per job,
                                                   and the slowest steps (docs/ci-speed.md); reads the repository's completed
                                                   runs with GITHUB_TOKEN (actions: read), changes nothing`;
const F_BUMP = `  fleet bump --to <release> [--fleet ${FLEET_FILE}] [--repos <owner/name,…>] [--open-prs] [--widen-range]
                                                   move every repository's engine pins (caller workflows: uses:, orchestrator_ref,
                                                   ENGINE_REF/TOOLKIT_REF, engine_ref; the root package.json's dependency on a
                                                   folder of the engine repository) to a release's commit; a dry run listing
                                                   every file and pin unless --open-prs, which opens one branch and one pull
                                                   request per repository with your own token (a moved dependency pin still
                                                   needs pnpm install for the lockfile)`;
const F_BUMP_DIR = `  fleet bump --to <release> --dir <checkout> [--write] [--sha <commit>] [--widen-range]
                                                   the same for ONE checkout, read from disk: a dry run unless --write, which
                                                   rewrites the files in place (then: pnpm install, the repository's checks,
                                                   push); --sha skips resolving the tag through GitHub`;
const F_LIST = `  fleet list [--fleet ${FLEET_FILE}] [--workspace-root <dir>] [--json]
                                                   the fleet file's repositories as the HQ (the one that
                                                   holds the fleet file) sees them: name, kind, ref, the checkout's path
                                                   next to it (../<name>; . for the HQ's own entry; the layout may say another place: docs/fleet.md), whether it is
                                                   checked out, its rules files and its worker; reads the file and the
                                                   disk only. With no fleet file: one line saying how to make one, exit 2`;
const F_WORKSPACE = `  fleet workspace --write <file>.code-workspace [--force] [--fleet ${FLEET_FILE}] [--workspace-root <dir>]
                                                   write a multi-root editor workspace file: the HQ and each checked-out
                                                   repository as a folder, paths relative to the file; never written by
                                                   anything else, and an existing file is kept unless --force`;
const F_CLONE = `  fleet clone [--fleet ${FLEET_FILE}] [--workspace-root <dir>] [--repos <name,…>] [--pull] [--json]
                                                   git clone every missing repository next to the HQ with
                                                   your own git access; a directory that exists is never touched;
                                                   --pull runs git pull --ff-only in the ones that are there`;
const F_EXEC = `  fleet exec [--fleet ${FLEET_FILE}] [--workspace-root <dir>] [--repos <name,…>] [--max <n>] [--include-hq] [--allow-absent] [--json] -- <command> [args…]
                                                   run one command (an argument list, never a shell string) in every
                                                   checked-out repository next to the HQ, --max at a time (default 4);
                                                   exit 1 if one fails or one is not checked out (--allow-absent: a repository
                                                   that is not there is named and skipped, as in a task folder)`;
const F_RUN = `  fleet run --task <file> [--skill <name>] [--fleet ${FLEET_FILE}] [--workspace-root <dir>] [--repos <name,…>] [--agent <worker>] [--max <n>] [--include-hq] [--allow-absent] [--dry-run] [--json]
                                                   start one worker per repository, in its checkout, with a prompt made of
                                                   the HQ's worker rules (agents.rules), the skill's SKILL.md when
                                                   --skill names one (.agents/skills/<name>) and the task file; the worker
                                                   is the command the fleet file's agents: block names (--agent, else the
                                                   entry's agent, else agents.default); prompts and logs are kept under
                                                   .orchestrator/agents/<run id>/; --dry-run starts nothing and prints each
                                                   directory and exact command; exit 1 if a worker fails`;
const F_SYNC = `  fleet sync --host <id> [--fleet ${FLEET_FILE}]     converge every container on the host from the fleet`;
const F_STATUS = `  fleet status [--host <id>] [--fleet ${FLEET_FILE}] [--offline] [--no-records] [--drift-dir <dir>] [--json]
                                                   every entry: owner, kind, sha, explicit or discovered, and from the
                                                   host's pod records how many pods hold it and when they last synced;
                                                   reads only (--offline: the file alone; --no-records: no host);
                                                   --drift-dir adds each repository's last drift result per stage from
                                                   a directory of <owner>__<repo>__<stage>.md summaries`;
const RESOURCES_DESTROY = `  resources destroy --host <id> --name <resource>`;
const INBOX_OPEN = `  secrets inbox open --host <id> (--name <NAME>[,<NAME>…] | --missing) [--page <https url>]
                                                   store a one-time key and print the seal link: one tap on a phone opens the seal page with a
                                                   field for each name. The page seals in the browser and shows the sealed text to copy.
                                                   --missing names every console credential the host still needs`;
const INBOX_ACCEPT = `  secrets inbox accept --host <id> [--overwrite]   the sealed text on stdin (it holds secrets: pipe it, never print it): store its values
                                                   (all or none) and burn the key (one use); refuses a name that already holds a
                                                   value unless --overwrite`;
const S_SET = `  secrets set <NAME> --host <id> [--developer <login>]
                                                   value read from stdin; --developer stores it as the developer's
                                                   own (NAME__<LOGIN>: a perDeveloper egress secret reads only that)`;
const TP = `  setup tailnet-policy --host <id> [--ports <a-b>] [--check]
                                                   print the tailnet policy fragment the host spec implies (people reach pods;
                                                   nothing starts from the host or a pod); --check reads the live policy and
                                                   fails while a rule lets the host or a pod open a connection. Never writes it`;
const TP_AGAINST = `  setup tailnet-policy [${FLEET_FILE}] --against <other ${FLEET_FILE}>... [--ports <a-b>] [--check]
                                                   several teams on one tailnet: one fragment where each team's group reaches only
                                                   that team's pods and the gateway nodes reach each other's cluster port; --check
                                                   reports each team's missing rule and any rule that crosses teams`;
const GHAPP = `  setup github-app --host <id> [--org <organisation>] [--name <app name>] [--page <https url>] [--github-url <url>]
                                                   create the ONE GitHub App the host's gateway acts as, from the host spec, with
                                                   no browser on this machine: prints one link a person opens on any device (a
                                                   phone will do); the page shows the one-time code sealed to the host's inbox`;
const GHAPP_SEALED = `  setup github-app --host <id> --sealed            the sealed code the link's page shows, on stdin: exchange it and store the
                                                   App's id, key and sign-in client under the names the spec reads (names only printed)`;
const GHAPP_PRINT = `  setup github-app --host <id> --print             what would be asked for and of whom; changes nothing`;
const APP_LINK = `  setup app link --host <id> --purpose <purpose> --repository <owner/name> [--org <organisation>] [--name <app name>] [--page <https url>]
                                                   a release App with one approval: verifies a stored one, else opens the inbox and prints the link.
                                                   replicator holds contents write, metadata read, workflows write, actions write;
                                                   release holds contents write, metadata read (docs/github-apps.md)`;
const APP_ACCEPT = `  setup app accept --host <id> --purpose <purpose> --repository <owner/name> [...]   the sealed code on stdin: exchange it, store <purpose>AppId and <purpose>AppPrivateKey, verify`;
const GHAPP_CHECK = `  setup github-app --host <id> --check [--fleet <${FLEET_FILE}>]   is the stored App installed on every repository the fleet lists (exit 1 if not)`;
const SETUP_REPO = `  setup repo [<folder>] [--name <name>] [--devcontainer <path>] [--port <label>=<number>[:public][:<health path>] …]
             [--script short|whole] [--no-check] [--pull-request] [--write] [--json]
                                                   one repository, no server: its cloud agent sessions can start set up.
                                                   Reads what it needs from its own files, and writes its dev-container
                                                   file (when it has none), a short setup script that names one release of
                                                   HQ by its commit, the hook that runs it, a GitHub check that proves it
                                                   and, where needed, a line of .gitignore. Shows the files; --write
                                                   writes them; --pull-request --write puts them in one pull request of
                                                   its own origin instead. A dev-container file that is there is used
                                                   as it is, in any of the places the specification names;
                                                   --devcontainer names one of several`;
const SETUP_REPO_REMOVE = `  setup repo [<folder>] --remove [--pull-request] [--write] [--json]
                                                   takes out what setup repo wrote and keeps what a person edited`;
const SETUP_REPO_PRINT = `  setup repo [<folder>] --print [--name <name>] [--devcontainer <path>]     the whole setup script on stdout: what the short one runs`;
const SETUP_FLEET = `  setup fleet --repo <owner/name>[@<ref>] [--repo …] (--users <login,login,…> | --org <organisation>)
              [--workspace <owner/name>[@<ref>] …] [--default <owner/name>] [--dir <HQ folder, default .hq>] [--write] [--json]
                                                   several repositories in one HQ: writes the fleet file (or adds the
                                                   repositories it does not list), clones what is missing next to the HQ,
                                                   links their skills and renders the sandbox script for all of them. Shows
                                                   the file; --write does it. Run again, it goes on from what is there`;
const SETUP_HOST = `  setup host --profile <name> --host <id> [--approve <digest>] [--json] [init host flags]
                                                   your own server, one resumable run: writes the host file, lists the
                                                   credentials a person must give (names only), and shows the plan with a
                                                   digest; --approve <digest> says yes to exactly that plan. The same run as
                                                   hq bootstrap; hq profiles lists the names`;
const TEAM = `  team list [--fleet ${FLEET_FILE}] [--json]            who may hold a pod, as the fleet file says it
  team add <login> [--write] [--json]              let a GitHub login hold a pod: adds it to every list of logins in the
                                                   fleet file and says what to run and what to send them; shows the change,
                                                   --write writes it. Where the file admits an organisation, its members
                                                   are the team and nothing has to change
  team remove <login> [--write] [--json]           take a login off those lists, and say what becomes of the pod`;
const BOOTSTRAP = `  bootstrap --host <id> [--approve <digest>] [--json] [init host and init fleet flags]
                                                   one resumable run from nothing to a host: writes the missing host and
                                                   fleet files from the flags you give, checks them, lists the credentials a
                                                   person must still give (names only), shows the host's plan with a digest,
                                                   and waits for --approve <digest>; the host itself is created by the
                                                   owner's own run, never from here. Remembers only a state and that digest
                                                   in .orchestrator/bootstrap/<host>.json; exit 0 once the host exists, 1 while
                                                   a person must act`;
const SETUP_PLAN = `  setup plan --host <id> [--json]                  which credentials the host still needs, where each comes from and who
                                                   acts (the engine, one browser approval, you); reads the spec and the
                                                   store's NAMES only, changes nothing; exit 1 while a required one is missing`;
const S_IMPORT = `  secrets import --host <id> --env-file <file> [--map <secret>=<VARIABLE>,…] [--dry-run] [--overwrite]
                                                   store every secret the host asks for that a private NAME=value file
                                                   holds (mode 600); prints names only; exit 1 if one is still missing`;
const S_REMOVE = `  secrets remove <NAME> --host <id> [--developer <login>] [--confirm "remove <NAME>"]
                                                   delete one stored secret for good; without --confirm it says what it
                                                   would delete and changes nothing; refused while the host spec names it`;
const S_LIST = `  secrets list --host <id> [--stale <days> [--strict]] [--json]
                                                   the names the provider holds (never a value); --stale: only the values
                                                   stored longer ago than that, with their ages, and the ones of unknown age
                                                   (stored before records existed: never counted as stale); --strict: exit 1
                                                   when any is stale; --json: storedAt and ageDays for each`;
const S_SCHEMA = `  secrets schema --host <id>                       the host's credential names as a varlock .env.schema (names only)`;
const STATE_KEY = `  state key --out <file>                           a new age identity in <file> (mode 600) and its recipient (age1…), for
                                                   the place a state is carried to`;
const STATE_EXPORT = `  state export --host <id> --recipient <age1…>[,…] --out <file>
                                                   the host's state and secret store as ONE file sealed to the recipients
                                                   (age): nobody without one of their identities opens it; names only printed`;
const STATE_IMPORT = `  state import --host <id> --in <file> (--identity <file> | --identity-env <NAME>)
                                                   open such a file and write the state into the backend the host spec
                                                   names, here; refuses to overwrite a state, reads the secret names back`;
const STATE_MOVE = `  state move --host <id> --to file|ephemeral|r2|s3 [--account <id>] [--region <r> --state-bucket <name>]
                                                   copy the host's state from the backend its spec names to another, read
                                                   the secret names back from it, then rewrite the spec's state block; the
                                                   source is left in place`;
const INFRA_DIFF = `  infra diff|deploy --config <orchestrator.config.ts> --stage <stage> [--allow-destroy <name,…>] [--policy <${FLEET_FILE}>] [--import <name=id,…>] [--approve <digest>] [--env-out <file> [--env-format shell|docker]] [--outputs-out <file>]
                                                   a repository's own environments: diff prints the steps, any
                                                   policy violation and a plan digest (it never applies); deploy
                                                   applies only a diff that passes the policy, and with --approve
                                                   (deploy only) only the plan that has that digest; --policy adds
                                                   the organisation's rules from a fleet file`;
const INFRA_REMOVE = `  infra remove --config <orchestrator.config.ts> --stage <stage> [--confirm "remove <stage>"] [--with-secrets] [--policy <${FLEET_FILE}>]
                                                   delete everything the stage created, its data included, and fail if
                                                   anything is left; without --confirm it lists what it would delete
                                                   and changes nothing (a preview needs no --confirm); --with-secrets
                                                   deletes the stage's stored secrets too`;
const INFRA_UNLOCK = `  infra unlock --config <orchestrator.config.ts> --stage <stage> (--yes | --confirm "unlock <stage>")
                                                   clear the stage's state lock, which a killed run leaves behind and
                                                   every later command then fails on; confirm that no run is using the stage`;
const INFRA_TOKEN_CHECK = `  infra token-check --config <orchestrator.config.ts> --stage <stage> [--json]
                                                   is the state token this repository's state account's, and no wider
                                                   (asks Cloudflare; exit 1 when it is refused; never prints the token)`;
const INFRA_WORKER = `  infra worker inspect --config <orchestrator.config.ts> --stage <stage> [--only <script,…>] [--account <id>] [--account-secret <NAME>] [--token-secret <NAME>] [--json]
                                                   read-only: what the Cloudflare account holds for the Workers today (each script's Durable Object
                                                   migration tag, compatibility date, classes and routes), the facts a wrangler-deployed Worker's
                                                   declaration is written from; names and tags only. Exit 1 when a --only name is not in the account`;
const INFRA_PREVIEWS = `  infra previews --config <orchestrator.config.ts> [--expired] [--remove --yes] [--json]
                                                   the app's preview stages in the state bucket, their age against the
                                                   declared ttl; --remove --yes removes the expired ones through
                                                   the same path as infra remove (never a stage the pattern does not make)`;
const INFRA_STAGE = `  infra stage --config <orchestrator.config.ts> --stage <stage> | --pull-request <number>   (what the stage is: a listed stage or a preview, protected or not, and the Terraform it needs; no credential)`;
const INFRA_STATIC = `  infra static-contract --config <orchestrator.config.ts> [--out <file>]
                                                   write the static-site toolkit's contract built from the config's static block (stdout without --out);
                                                   exit 3 when the config publishes no static site`;
const INFRA_DRIFT = `  infra drift --config <orchestrator.config.ts> --stage <stage> [--policy <${FLEET_FILE}>] [--summary-out <file.md>]
                                                   refresh the stage's state from the cloud and compare it with the
                                                   program; never applies. Exit 0 clean, 2 drift (1 = the run failed)`;
const IS_SET = `  infra secrets set <NAME> [--if-absent] [--all-stages] --config <orchestrator.config.ts> --stage <stage>
                                                   store a secret of one stage (value on stdin)`;
const IS_GET = `  infra secrets get <NAME> --out <file> --config … --stage …
                                                   write one stored value to a 0600 file (masked, never printed)`;
const IS_CHECK = `  infra secrets check [--json] --config … --stage …
                                                   the secrets the config's secrets block requires but the stage lacks (names only; exit 1 if any)`;
const IS_ENSURE = `  infra secrets ensure [--values-file <0600 file>] [--all-stages] --config … --stage …
                                                   store what the schema declares: given in the values file, else generated
                                                   (x-generate); a name already set is kept; never prints a value
                                                   infra diff and deploy run the same check before planning`;
const S_ROTATE = `  secrets rotate <NAME> --host <id> [--yes]        mint a fresh GATEWAY_BROKER_SECRET and write it to the provider
                                                   (never printed); it invalidates every pod's broker capability
                                                   and needs --yes
  secrets rotate GATEWAY_BROKER_SECRET --host <id> --overlap
                                                   rotate without signing everyone out: the old value is kept as
                                                   GATEWAY_BROKER_SECRET_PREVIOUS, which gateway still verifies
                                                   under (it signs under the new one only); no --yes needed
  secrets rotate GATEWAY_BROKER_SECRET --host <id> --finish
                                                   end the overlap: remove the previous key, once every pod has
                                                   been provisioned again (--overlap and --finish: one at a time)`;
const INIT = `  init [--dir <repo>] [--name <app>] [--zone <dns zone>] [--profile static-site|worker|site-and-worker|<standard>] [--account <id>] [--ref <sha>] [--release <tag>] [--standards <dir>]
                                                   scaffold a repository's files: a dev-container file, orchestrator.config.ts
                                                   and the profile's files (a static contract, a Worker script);
                                                   --static is --profile static-site; a standard's name (repo, or one
                                                   of a set replica.json names, or --standards <dir>) adds the
                                                   standard's files, its rendered pipelines pinned to --ref (default:
                                                   the release this engine checkout runs) and a
                                                   config declaring it; refuses to overwrite and lists what exists`;
const INIT_HOST = `  init host --profile docker [--id <id>, default local] [--port <loopback port>] [--state file|ephemeral] [--gateway [--tailnet <tail1234.ts.net>] [--gateway-tag <release tag>] [--managers <login,…>]]
            [--dir <HQ folder, default .hq>]
                                                   Docker on the machine hq runs on: no server, no zone, no key; names
                                                   under localhost, images built on this machine (experimental); the state is
                                                   ephemeral by default where CI is set (the machine ends with the run);
                                                   --gateway adds the sign-in (the GitHub App), without it nobody signs in;
                                                   --tailnet serves the gateway and the app to your tailnet over HTTPS (experimental)
  init host --profile ssh|hetzner|aws --id <id> --zone <dns zone> [--dir <HQ folder, default .hq>] [--email <contact>]
            [--address <ip> | --terraform <folder> [--terraform-output <name>]] [--ssh-user <login> --state file|s3|r2] [--region <r> --state-bucket <name> --hosted-zone <id> --instance-type <t>]
            [--account <id> --server-type <t> --location <l> --tag <tag>]
            [--gateway [--gateway-tag <release tag>] [--managers <login,…>]] [--image-namespace <registry/namespace> --image-signer <owner/name@branch>] [--private-images]
                                                   write hosts/<id>.yml for a server: one you already run (ssh, any
                                                   cloud), the reference host (hetzner) or one AWS account (aws); checked
                                                   against the schema, never overwrites, and lists the secrets still to store;
                                                   without --address, ssh takes the server from the Terraform folder
                                                   of your checkouts whose output holds its address; --terraform names it;
                                                   --gateway adds the sign-in service's block (people's sign-in, the pods' coordination)
                                                   --managers names who connects the team's apps (setup host: the first of --users)
                                                   --image-namespace writes image.namespace: where your own image pipeline pushes (default: this HQ's GitHub owner, read from origin, with the signer and --private-images)
                                                   --image-signer writes image.signedBy: the repository and branch whose images.yml signs them (acme/hq@main) (required with --image-namespace)
                                                   --private-images adds image.pull: the images are private, so the host stores a registry read token`;
const INIT_FLEET = `  init fleet --host <id> --repo <owner/name>[@<ref>] [--repo …] (--users <login,login,…> | --org <organisation>)
             [--workspace <owner/name>[@<ref>] …] [--default <owner/name>] [--dir <HQ folder, default .hq>]
                                                   write ${FLEET_FILE}, the fleet file of a host that gives each engineer
                                                   a pod: one entry per --repo (a branch, \`main\` unless @<ref>); each
                                                   --workspace <owner/name> is a clone with no container; --default is the
                                                   pod's first repository (default: the first --repo); both repeat or take
                                                   a comma list; --users or --org says who may hold a pod (one is
                                                   required). Checked against the schema, never overwrites`;
const INIT_WORKFLOW = `  init workflow --host <id> [--dir <repo>] [--ref <sha>] [--release <tag>]
                                                   write .github/workflows/orchestrator.yml, the host's workflow (every
                                                   host and pod action from the Actions tab): one job that calls the
                                                   engine's reusable workflow, both pins the one commit --ref names
                                                   (default: the release this engine checkout runs); written once and
                                                   yours from then on, never overwritten`;
const INIT_DEVCONTAINER = `  init devcontainer [--dir <repo>] [--name <repo name>] [--image <image> | --image-namespace <registry/namespace>]
                    [--port <label>=<number>[:public][:<health path>] …] [--postgres] [--engine <range>]
                                                   write .devcontainer/devcontainer.json: the standard file with the engine's
                                                   block; --port repeats, the first is the default port (default: web=3000:public:/);
                                                   --postgres adds the container's own database; read back through the engine's
                                                   own reader before it is written, never overwrites;
                                                   --image-namespace names where your HQ's images are (\`image\` = <it>/factory-base:<float>)`;
const REPO_NEW = `  repo new <name> [--profile static-site|worker|site-and-worker] [--fleet ${FLEET_FILE}] [--workspace-root <dir>] [--owner <login>] [--ref <sha>] [--release <tag>]
           [--standard <id>] [--standards <dir>] [--write] [--json]
                                                   a new repository with every feature from its first commit, as a folder
                                                   next to the HQ (../<name>) and an entry in the fleet file:
                                                   the standard's layout, the dev-container file, the environments config
                                                   (--profile: a static site, a Worker or both; none: the bare stages), the
                                                   CI and release callers pinned to --ref (default: the release this engine
                                                   checkout runs), its own AGENTS.md pointing back
                                                   at the HQ, and CLAUDE.md importing it. The entry copies the HQ's
                                                   access block and has no allow: it grants nothing. --owner is the GitHub
                                                   owner of the new repository (default: the owner of the HQ's origin
                                                   remote). A dry run unless --write, which refuses a name in the fleet or a
                                                   folder with files and never overwrites; run again with the same flags
                                                   it changes nothing. Runs no git and makes no network call: prints the
                                                   commands for the first commit and the repository on the code host`;
const STD_CHECK = `  standard check [--dir <repo>] [--profile <name>] [--standards <dir>] [--strict] [--json]
                                                   does a repository's tree follow its standard (apps/ and packages/, the
                                                   root files, each unit's contract); the profile and what is deliberately
                                                   different are declared in orchestrator.config.ts (standard: { profile,
                                                   source? }); a standard is found in --standards <dir> (or
                                                   ORCHESTRATOR_STANDARDS_DIR), the config's source, the sets replica.json names,
                                                   then the engine's own; read-only`;
const STD_SYNC = `  standard sync [--dir <repo>] [--profile <name>] [--standards <dir>] [--name <name>] [--ref <sha>] [--release <tag>] [--write] [--json]
                                                   the files the standard starts a repository with (workspace root, base tsconfig,
                                                   .gitignore, README, CLAUDE.md, the CI caller): a dry run, --write creates the
                                                   missing ones and never overwrites`;
const STD_NEW = `  standard new <app|package> <name> [--dir <repo>] [--profile <name>] [--standards <dir>] [--ref <sha>] [--release <tag>]
                                                   a new unit that already follows the contract (package.json, tsconfig.json, src/);
                                                   --ref is the release commit a set's unit template pins (a dependency on the
                                                   engine repository); default: the release this engine checkout runs,
                                                   else a placeholder doctor refuses`;
const STD_ADOPT = `  standard adopt [--dir <repo>] [--profile <name>] [--standards <dir>] [--json]
                                                   the plan for an existing tree: files to add, folders to move (with the number of
                                                   files that mention each), edits; changes nothing`;
const DOCTOR_DIR = `  doctor [--dir <repo> [--stage <stage>]] [--fleet <${FLEET_FILE}>] [--strict] [--json]
                                                   do a repository's files agree (dev-container file, environments config,
                                                   static contract, workflows: stages, projects, zones, state account, engine
                                                   range, release pins, each replica: target, last published tag, whether its App is
                                                   stored, by name, when --stage is given), and across the fleet which state accounts are shared`;
const DOCTOR = `  doctor [${FLEET_FILE}] [--host <id>] [--strict] [--json]      the SKEW report: engine sha, the caller's pins, base image, gateway tag, host, and this device's key exchange with the pod;
                                                   with --host, also the host's readiness, which probes this machine and the vendor: the checks of its
                                                   profile (docker, ssh, tailscale, the secrets it reads, one read of the vendor's API), each ok,
                                                   missing, failed, warning or skip, 10 s per probe, never a billed call; exit 1 on a skew, or on a
                                                   required readiness line that is missing or failed`;
const FOOTER = `  <id> names hosts/<id>.yml in the HQ folder (or a path to a .yml). The HQ folder is the .hq/ of the repository FACTORY_ROOT names when set, else the
  .hq/ folder found from the folder you run in (up to the top of the git work tree), else .hq/ of the repository you
  are in, where a new HQ is made.`;
const HOST_OUTPUTS = `  host outputs --host <id>                         the host stack's outputs as an independent reader sees them
                                                   (never decrypted), as JSON: the deploy workflow's outputs gate`;
const S_IMPORT_FROM_ENV = `  secrets import --host <id> --from-env [--map <secret>=<VARIABLE>,…] [--dry-run] [--overwrite] [--mint]
                                                   the same from this shell's environment instead of a file;
                                                   --mint also mints each secret the engine generates for the
                                                   gateway (the broker key) that the store does not hold`;
const VERSION = `  version                                          the engine's release`;
const WHERE = `  where [--host <id>] [--skip-hosts] [--json]      what this place can do: the container engines (and whether a container
                                                   starts), the proxy and CA this
                                                   machine runs with, which hosts of egress hosts answer, whether the
                                                   home folder survives and a browser is here; the place to use, and
                                                   the next command. Changes nothing`;
const TRY = `  try [<owner>/<name>] [--port <n>] [--setup "<command>"] [--run "<command>" --serves <n>] [--verbose]
                                                   HQ on this machine in one command: Linux with Docker, no server and no account.
                                                   Builds the developer image (10 to 15 minutes, the first time), starts the host and
                                                   makes a container of a public repository (default: octocat/Hello-World), under
                                                   localhost only. --run starts its app, which listens on --serves on 0.0.0.0 and
                                                   answers / with 200 (default: a web server of its files); --setup runs once before
                                                   it; --port is the local port the names answer on, when 80 is taken`;
const TRY_SHELL = `  try shell [<name>] [-- <command>]                a shell in the trial's container, or one command in it`;
const TRY_DOWN = `  try down --yes [--verbose]                       remove the trial: its containers with their files, and the host; the image stays`;
const PROFILES = `  profiles [--json]                                the host profiles: each one's machine, runtime and transport, what it gives
                                                   (gateway, tailnet, pod run, gpu, arch) and what doctor --host checks`;

// The option shapes, once.
const str = { type: "string" } as const;
const strs = { type: "string", multiple: true } as const;
const bool = { type: "boolean" } as const;

/** `--host`, `--json`: the most common pair. */
const HOST = { host: str } as const;
const JSON_FLAG = { json: bool } as const;

/** What `init host` reads (and `bootstrap`, which writes the same file). */
const INIT_HOST_OPTIONS = {
  dir: str,
  profile: str,
  id: str,
  zone: str,
  email: str,
  address: str,
  "ssh-user": str,
  terraform: str,
  "terraform-output": str,
  state: str,
  region: str,
  "state-bucket": str,
  "instance-type": str,
  "hosted-zone": str,
  account: str,
  "server-type": str,
  location: str,
  tag: str,
  gateway: bool,
  tailnet: str,
  "gateway-tag": str,
  managers: strs,
  "image-namespace": str,
  "image-signer": str,
  "private-images": bool,
  port: str,
  context: str,
  "allow-exec-plugins": bool,
  "load-balancer": bool,
  "tls-secret": str,
  "cert-issuer": str,
} as const;

/** What `init fleet` reads (and `bootstrap`). */
const INIT_FLEET_OPTIONS = {
  dir: str,
  host: str,
  repo: strs,
  workspace: strs,
  default: str,
  users: strs,
  org: str,
} as const;

/** `bootstrap` and `setup host`: the flags of both init verbs. */
const BOOTSTRAP_OPTIONS = {
  ...INIT_HOST_OPTIONS,
  ...INIT_FLEET_OPTIONS,
  json: bool,
  approve: str,
} as const;

const CONTAINER_OPTIONS = {
  host: str,
  user: str,
  repo: str,
  entry: str,
  by: str,
} as const;

/** The infra verbs that plan the stage's program. */
const INFRA_PLAN_OPTIONS = {
  config: str,
  stage: str,
  "allow-destroy": str,
  import: str,
  policy: str,
} as const;

const STANDARD_OPTIONS = { dir: str, profile: str, standards: str } as const;

const FLEET_HQ_OPTIONS = { fleet: str, "workspace-root": str } as const;

async function versionVerb(ctx: VerbContext): Promise<number> {
  ctx.io.out(`orchestrator ${ENGINE_VERSION}`);
  return 0;
}

// The handlers' modules load when one of their verbs runs. `require`, not `import()`: tsx's
// CommonJS hook (bin/orchestrator.js) maps `./x.js` to `./x.ts` for require only. Each is written
// out where it is used so the dependency checks see which export a verb reaches.
/* oxlint-disable typescript/no-require-imports */
export const VERBS: Readonly<Record<string, VerbSpec>> = {
  validate: {
    summary:
      "check a fleet file or a dev-container file; with --against, several teams' fleets",
    usage: [V_VALIDATE, V_VALIDATE_AGAINST, V_VALIDATE_SIBLINGS],
    options: {
      ...HOST,
      ...JSON_FLAG,
      offline: bool,
      siblings: bool,
      "workspace-root": str,
      against: strs,
    },
    load: async () =>
      (require("./validate-verbs.js") as typeof import("./validate-verbs.js"))
        .validateVerb,
  },
  plan: {
    summary: "what provision would do for one developer's container or pod",
    usage: [PLAN],
    options: { ...HOST, ...JSON_FLAG, user: str, entry: str, offline: bool },
    load: async () =>
      (require("./plan-verbs.js") as typeof import("./plan-verbs.js")).planVerb,
  },
  "plan host": {
    summary: "a gated preview of the host stack, or what n pods need",
    usage: [PLAN_HOST, PLAN_HOST_PODS],
    options: { ...HOST, ...JSON_FLAG, pods: str, fleet: str },
    load: async () =>
      (require("./plan-verbs.js") as typeof import("./plan-verbs.js"))
        .planHostVerb,
  },
  "host up": {
    summary: "create or update the host",
    usage: [HOST_UP],
    options: {
      ...HOST,
      fleet: str,
      sysbox: bool,
      ttl: str,
    },
    load: async () =>
      (require("./host/verbs.js") as typeof import("./host/verbs.js"))
        .hostUpVerb,
  },
  "host converge": {
    summary: "converge an existing host to its spec",
    usage: [HOST_UP],
    options: { ...HOST, fleet: str, sysbox: bool },
    load: async () =>
      (require("./host/verbs.js") as typeof import("./host/verbs.js"))
        .hostConvergeVerb,
  },
  "host outputs": {
    summary: "the host stack's outputs, as JSON",
    usage: [HOST_OUTPUTS],
    options: { ...HOST },
    load: async () =>
      (require("./host/verbs.js") as typeof import("./host/verbs.js"))
        .hostOutputsVerb,
  },
  "host diagnostics": {
    summary: "read-only Tunnel/Traefik/gateway logs",
    usage: [HOST_DIAGNOSTICS],
    options: { ...HOST },
    load: async () =>
      (require("./host/verbs.js") as typeof import("./host/verbs.js"))
        .hostDiagnosticsVerb,
  },
  "host trust": {
    summary: "record the host's ssh host key after a rebuild",
    usage: [HOST_TRUST],
    options: { ...HOST, fingerprint: str },
    load: async () =>
      (require("./host/verbs.js") as typeof import("./host/verbs.js"))
        .hostTrustVerb,
  },
  "gateway backup": {
    summary: "copy a host's gateway data into a file",
    usage: [GATEWAY_BACKUP],
    options: { ...HOST, file: str },
    load: async () =>
      (require("./host/verbs.js") as typeof import("./host/verbs.js"))
        .gatewayBackupVerb,
  },
  "gateway restore": {
    summary: "put a gateway backup on a host",
    usage: [GATEWAY_RESTORE],
    options: { ...HOST, file: str, replace: bool },
    load: async () =>
      (require("./host/verbs.js") as typeof import("./host/verbs.js"))
        .gatewayRestoreVerb,
  },
  "host move": {
    summary: "move a host's pods and gateway to another host",
    usage: [HOST_MOVE],
    options: {
      from: str,
      to: str,
      fleet: str,
      unfreeze: bool,
      yes: bool,
      "dry-run": bool,
      "without-docker-data": bool,
      ...JSON_FLAG,
    },
    load: async () =>
      (require("./host/verbs.js") as typeof import("./host/verbs.js"))
        .hostMoveVerb,
  },
  "host wake": {
    summary: "start a server that stopped itself while every pod slept",
    usage: [HOST_WAKE],
    options: { ...HOST },
    load: async () =>
      (require("./container/verbs.js") as typeof import("./container/verbs.js"))
        .hostWakeVerb,
  },
  "host images": {
    summary: "build a host's images on this machine",
    usage: [HOST_IMAGES],
    options: { ...HOST },
    load: async () =>
      (require("./host/verbs.js") as typeof import("./host/verbs.js"))
        .hostImagesVerb,
  },
  "sandbox setup": {
    summary: "the setup script of a sandbox that has no container runtime",
    usage: [SANDBOX_SETUP],
    options: {
      ...FLEET_HQ_OPTIONS,
      ...JSON_FLAG,
      platform: str,
      out: str,
      pins: bool,
    },
    load: async () =>
      (
        require("./runtime/in-place/verb.js") as typeof import("./runtime/in-place/verb.js")
      ).sandboxSetupVerb,
  },
  "sandbox pointers": {
    summary:
      "the pointer files of a folder that holds several repositories, so every tool finds the HQ",
    usage: [SANDBOX_POINTERS],
    options: {
      ...FLEET_HQ_OPTIONS,
      ...JSON_FLAG,
      dir: str,
      "dry-run": bool,
    },
    load: async () =>
      (
        require("./runtime/in-place/pointers.js") as typeof import("./runtime/in-place/pointers.js")
      ).sandboxPointersVerb,
  },
  "features list": {
    summary: "the Dev Container Features the engine ships",
    usage: [FEATURES_LIST],
    options: { ...JSON_FLAG },
    load: async () =>
      (require("./features/verb.js") as typeof import("./features/verb.js"))
        .featuresListVerb,
  },
  "features build": {
    summary: "build the image of the Features a dev-container file asks for",
    usage: [FEATURES_BUILD],
    options: { ...HOST, devcontainer: str, tag: str, from: str, print: bool },
    load: async () =>
      (require("./features/verb.js") as typeof import("./features/verb.js"))
        .featuresBuildVerb,
  },
  "devcontainer build": {
    summary:
      "build the image a pod runs from a repository's own dev-container file",
    usage: [DEVCONTAINER_BUILD],
    options: { ...HOST, tag: str, from: str, push: bool, print: bool },
    load: async () =>
      (
        require("./devcontainer/verb.js") as typeof import("./devcontainer/verb.js")
      ).devcontainerBuildVerb,
  },
  "egress hosts": {
    summary: "every host name a host needs to reach, for an allowlist",
    usage: [EGRESS_HOSTS],
    options: { ...HOST, ...JSON_FLAG, fleet: str, devcontainer: str },
    load: async () =>
      (require("./egress/verb.js") as typeof import("./egress/verb.js"))
        .egressHostsVerb,
  },
  "host cost": {
    summary: "what the host's machine may cost in a month, against its budget",
    usage: [HOST_COST],
    options: { ...HOST, ...JSON_FLAG },
    load: async () =>
      (require("./host/verbs.js") as typeof import("./host/verbs.js"))
        .hostCostVerb,
  },
  "host down": {
    summary: "destroy the host (--yes), or list the steps (--dry-run)",
    usage: [HOST_DOWN],
    options: { ...HOST, "dry-run": bool, yes: bool },
    load: async () =>
      (require("./host/verbs.js") as typeof import("./host/verbs.js"))
        .hostDownVerb,
  },
  "tailnet cleanup": {
    summary: "remove named tailnet registrations",
    usage: [TAILNET_CLEANUP],
    options: { ...HOST, names: str },
    load: async () =>
      (require("./host/verbs.js") as typeof import("./host/verbs.js"))
        .tailnetCleanupVerb,
  },
  "container provision": {
    summary: "provision a developer's container, or the whole pod",
    usage: [C_PROVISION, C_NOTE, POD_HEADER, POD_PROVISION],
    options: { ...CONTAINER_OPTIONS, "from-checkpoint": str },
    load: async () =>
      (require("./container/verbs.js") as typeof import("./container/verbs.js"))
        .containerProvisionVerb,
  },
  "container checkpoint": {
    summary:
      "save one developer container: its image changes, clone and database",
    usage: [C_CHECKPOINT],
    options: { host: str, user: str, repo: str, entry: str },
    load: async () =>
      (require("./container/verbs.js") as typeof import("./container/verbs.js"))
        .containerCheckpointVerb,
  },
  "container checkpoint list": {
    summary: "a person's pod checkpoints",
    usage: [C_CHECKPOINT],
    options: { host: str, user: str, ...JSON_FLAG },
    load: async () =>
      (require("./container/verbs.js") as typeof import("./container/verbs.js"))
        .containerCheckpointListVerb,
  },
  "container checkpoint delete": {
    summary: "remove one of a person's pod checkpoints",
    usage: [C_CHECKPOINT],
    options: { host: str, user: str, id: str },
    load: async () =>
      (require("./container/verbs.js") as typeof import("./container/verbs.js"))
        .containerCheckpointDeleteVerb,
  },
  "container access-check": {
    summary: "read-only pod broker preflight",
    usage: [C_ACCESS_CHECK],
    options: CONTAINER_OPTIONS,
    load: async () =>
      (require("./container/verbs.js") as typeof import("./container/verbs.js"))
        .containerAccessCheckVerb,
  },
  "container sync": {
    summary: "move a container, or a pod's members, to a branch",
    usage: [C_SYNC, C_NOTE, POD_HEADER, POD_SYNC],
    options: { ...CONTAINER_OPTIONS, branch: str },
    load: async () =>
      (require("./container/verbs.js") as typeof import("./container/verbs.js"))
        .containerSyncVerb,
  },
  "container teardown": {
    summary: "stop a container or the whole pod, keeping its volumes",
    usage: [C_TEARDOWN, C_NOTE, POD_HEADER, POD_TEARDOWN],
    options: { ...CONTAINER_OPTIONS, "dry-run": bool },
    load: async () =>
      (require("./container/verbs.js") as typeof import("./container/verbs.js"))
        .containerTeardownVerb,
  },
  "container purge": {
    summary: "remove a container or the whole pod, volumes included",
    usage: [C_TEARDOWN, C_NOTE, POD_HEADER, POD_TEARDOWN],
    options: { ...CONTAINER_OPTIONS, "dry-run": bool },
    load: async () =>
      (require("./container/verbs.js") as typeof import("./container/verbs.js"))
        .containerPurgeVerb,
  },
  "container shell": {
    summary: "a shell in a container on a host that is this machine",
    usage: [C_SHELL],
    options: { host: str, user: str, repo: str, entry: str },
    load: async () =>
      (require("./container/verbs.js") as typeof import("./container/verbs.js"))
        .containerShellVerb,
  },
  "container cache prune": {
    summary: "remove the host's cache volumes no container uses",
    usage: [C_CACHE_PRUNE],
    options: { ...HOST, ...JSON_FLAG },
    load: async () =>
      (require("./container/verbs.js") as typeof import("./container/verbs.js"))
        .containerCachePruneVerb,
  },
  "pod sleep": {
    summary: "put your pod to sleep now; nothing is removed",
    usage: [POD_SLEEP],
    options: { ...HOST, ...JSON_FLAG, user: str, repo: str },
    load: async () =>
      (require("./container/verbs.js") as typeof import("./container/verbs.js"))
        .podSleepVerb,
  },
  "pod wake": {
    summary: "start a pod that sleeps",
    usage: [POD_SLEEP],
    options: { ...HOST, ...JSON_FLAG, user: str, repo: str },
    load: async () =>
      (require("./container/verbs.js") as typeof import("./container/verbs.js"))
        .podWakeVerb,
  },
  "pod keep-awake": {
    summary: "keep your pod from sleeping for some time",
    usage: [POD_KEEP],
    options: { ...HOST, ...JSON_FLAG, user: str, repo: str, for: str },
    load: async () =>
      (require("./container/verbs.js") as typeof import("./container/verbs.js"))
        .podKeepAwakeVerb,
  },
  "pod storage remove": {
    summary: "delete what a repository that left the fleet left in your pod",
    usage: [POD_STORAGE],
    options: { ...HOST, ...JSON_FLAG, user: str, repo: str, confirm: str },
    load: async () =>
      (require("./container/verbs.js") as typeof import("./container/verbs.js"))
        .podStorageRemoveVerb,
  },
  "pod run": {
    summary:
      "run this machine's work tree in a pod with one command; its exit code",
    usage: [POD_RUN, POD_RUN_PLAN],
    options: {
      ...HOST,
      ...JSON_FLAG,
      user: str,
      repo: str,
      entry: str,
      dir: str,
      env: strs,
      download: strs,
      junit: strs,
      keep: bool,
      install: bool,
      plan: bool,
      "allow-large": bool,
      "allow-deletions": bool,
    },
    load: async () =>
      (require("./container/verbs.js") as typeof import("./container/verbs.js"))
        .podRunVerb,
  },
  "pod runs": {
    summary: "the pod runs recorded on this machine",
    usage: [POD_RUNS],
    options: { ...JSON_FLAG, run: str },
    load: async () =>
      (require("./container/verbs.js") as typeof import("./container/verbs.js"))
        .podRunsVerb,
  },
  "container select": {
    summary: "point the pod's apex and :22 at one member",
    usage: [C_SELECT, C_NOTE, POD_HEADER, POD_SELECT],
    options: CONTAINER_OPTIONS,
    load: async () =>
      (require("./container/verbs.js") as typeof import("./container/verbs.js"))
        .containerSelectVerb,
  },
  "replicator export": {
    summary: "the public copy of a release for one owner",
    usage: [R_EXPORT],
    options: {
      rev: str,
      tag: str,
      owner: str,
      "owner-name": str,
      "api-origin": str,
      value: strs,
      manifest: str,
      out: str,
      name: str,
    },
    load: async () =>
      (
        require("./replicator.js") as typeof import("./replicator.js")
      ).replicatorVerb("export"),
  },
  "replicator check": {
    summary: "the leak gate of a copy",
    usage: [R_CHECK],
    options: {
      source: str,
      "target-owner": str,
      "allow-value": strs,
      manifest: str,
      run: bool,
      "keep-going": bool,
      "checked-tree": str,
      "write-tree": str,
      all: bool,
      json: str,
    },
    load: async () =>
      (
        require("./replicator.js") as typeof import("./replicator.js")
      ).replicatorVerb("check"),
  },
  "replicator notes": {
    summary: "the release notes of a tag",
    usage: [R_NOTES],
    options: {
      tag: str,
      rev: str,
      owner: str,
      "allow-value": strs,
      manifest: str,
      out: str,
    },
    load: async () =>
      (
        require("./replicator.js") as typeof import("./replicator.js")
      ).replicatorVerb("notes"),
  },
  "replicator publish": {
    summary: "publish a release commit and its tag on the target repository",
    usage: [R_PUBLISH],
    options: {
      dir: str,
      tag: str,
      remote: str,
      mode: str,
      notes: str,
      owner: str,
      "allow-value": strs,
      manifest: str,
      "dry-run": bool,
    },
    load: async () =>
      (
        require("./replicator.js") as typeof import("./replicator.js")
      ).replicatorVerb("publish"),
  },
  "ci audit": {
    summary: "where CI time goes, per job at p50/p95",
    usage: [CI_AUDIT],
    options: {
      ...JSON_FLAG,
      workflow: strs,
      runs: str,
      repo: str,
      branch: str,
      event: str,
      fixture: str,
    },
    load: async () =>
      (require("./ci/verb.js") as typeof import("./ci/verb.js")).ciAuditVerb,
  },
  "fleet bump": {
    summary: "move every repository's engine pins to a release",
    usage: [F_BUMP, F_BUMP_DIR],
    options: {
      ...JSON_FLAG,
      to: str,
      fleet: str,
      repos: str,
      "open-prs": bool,
      "widen-range": bool,
      "dry-run": bool,
      dir: str,
      write: bool,
      sha: str,
    },
    load: async () =>
      (require("./fleet/verbs.js") as typeof import("./fleet/verbs.js"))
        .fleetBumpVerb,
  },
  "fleet list": {
    summary: "the fleet's repositories and their checkouts",
    usage: [F_LIST],
    options: { ...FLEET_HQ_OPTIONS, ...JSON_FLAG },
    load: async () =>
      (require("./fleet/verbs.js") as typeof import("./fleet/verbs.js"))
        .fleetListVerb,
  },
  "fleet workspace": {
    summary: "write a multi-root editor workspace file",
    usage: [F_WORKSPACE],
    options: { ...FLEET_HQ_OPTIONS, write: str, force: bool },
    load: async () =>
      (require("./fleet/verbs.js") as typeof import("./fleet/verbs.js"))
        .fleetWorkspaceVerb,
  },
  "fleet clone": {
    summary: "clone every missing repository next to the HQ",
    usage: [F_CLONE],
    options: { ...FLEET_HQ_OPTIONS, ...JSON_FLAG, repos: str, pull: bool },
    load: async () =>
      (require("./fleet/verbs.js") as typeof import("./fleet/verbs.js"))
        .fleetCloneVerb,
  },
  "fleet exec": {
    summary: "run one command in every checkout",
    usage: [F_EXEC],
    options: {
      ...FLEET_HQ_OPTIONS,
      ...JSON_FLAG,
      repos: str,
      max: str,
      "include-hq": bool,
      "allow-absent": bool,
    },
    load: async () =>
      (require("./fleet/verbs.js") as typeof import("./fleet/verbs.js"))
        .fleetExecVerb,
  },
  "fleet run": {
    summary: "start one worker per repository with a task",
    usage: [F_RUN],
    options: {
      ...FLEET_HQ_OPTIONS,
      ...JSON_FLAG,
      task: str,
      skill: str,
      repos: str,
      agent: str,
      max: str,
      "include-hq": bool,
      "allow-absent": bool,
      "dry-run": bool,
    },
    load: async () =>
      (require("./fleet/verbs.js") as typeof import("./fleet/verbs.js"))
        .fleetRunVerb,
  },
  "fleet sync": {
    summary: "converge every container on the host from the fleet",
    usage: [F_SYNC],
    options: { ...HOST, fleet: str },
    load: async () =>
      (require("./container/verbs.js") as typeof import("./container/verbs.js"))
        .fleetSyncVerb,
  },
  "fleet sleep": {
    summary:
      "which pods sleep, when each was last in use and when it goes to sleep",
    usage: [F_SLEEP],
    options: { ...HOST, ...JSON_FLAG },
    load: async () =>
      (require("./container/verbs.js") as typeof import("./container/verbs.js"))
        .fleetSleepVerb,
  },
  "fleet status": {
    summary: "every fleet entry and the pods that hold it",
    usage: [F_STATUS],
    options: {
      ...HOST,
      ...JSON_FLAG,
      fleet: str,
      offline: bool,
      "no-records": bool,
      "drift-dir": str,
    },
    load: async () =>
      (require("./container/verbs.js") as typeof import("./container/verbs.js"))
        .fleetStatusVerb,
  },
  "resources destroy": {
    summary: "empty and delete one host resource",
    usage: [RESOURCES_DESTROY],
    options: { ...HOST, name: str },
    load: async () =>
      (require("./host/verbs.js") as typeof import("./host/verbs.js"))
        .resourcesDestroyVerb,
  },
  "secrets inbox open": {
    summary: "store a one-time key and print the seal link",
    usage: [INBOX_OPEN],
    options: { ...HOST, name: str, missing: bool, page: str },
    load: async () =>
      (require("./secrets-verbs.js") as typeof import("./secrets-verbs.js"))
        .secretsInboxOpenVerb,
  },
  "secrets inbox accept": {
    summary: "store the sealed values read from stdin",
    usage: [INBOX_ACCEPT],
    options: { ...HOST, overwrite: bool },
    load: async () =>
      (require("./secrets-verbs.js") as typeof import("./secrets-verbs.js"))
        .secretsInboxAcceptVerb,
  },
  "secrets set": {
    summary: "store one secret in the host's provider (value on stdin)",
    usage: [S_SET],
    options: { ...HOST, developer: str },
    load: async () =>
      (require("./secrets-verbs.js") as typeof import("./secrets-verbs.js"))
        .secretsSetVerb,
  },
  "secrets remove": {
    summary: "delete one secret from the host's provider",
    usage: [S_REMOVE],
    options: { ...HOST, developer: str, confirm: str },
    load: async () =>
      (require("./secrets-verbs.js") as typeof import("./secrets-verbs.js"))
        .secretsRemoveVerb,
  },
  "setup tailnet-policy": {
    summary: "the tailnet policy fragment the host spec implies",
    usage: [TP, TP_AGAINST],
    options: { ...HOST, ports: str, check: bool, against: strs },
    load: async () =>
      (require("./setup/verbs.js") as typeof import("./setup/verbs.js"))
        .setupTailnetPolicyVerb,
  },
  "setup github-app": {
    summary: "create the GitHub App the host's gateway acts as",
    usage: [GHAPP, GHAPP_SEALED, GHAPP_PRINT, GHAPP_CHECK],
    options: {
      ...HOST,
      org: str,
      name: str,
      print: bool,
      "github-url": str,
      page: str,
      sealed: bool,
      check: bool,
      fleet: str,
    },
    load: async () =>
      (require("./setup/verbs.js") as typeof import("./setup/verbs.js"))
        .setupGithubAppVerb,
  },
  "setup app link": {
    summary: "a release App with one approval: the link",
    usage: [APP_LINK],
    options: {
      ...HOST,
      purpose: str,
      repository: str,
      org: str,
      name: str,
      page: str,
    },
    load: async () =>
      (require("./setup/verbs.js") as typeof import("./setup/verbs.js"))
        .setupAppLinkVerb,
  },
  "setup app accept": {
    summary: "a release App with one approval: the sealed code on stdin",
    usage: [APP_ACCEPT],
    options: {
      ...HOST,
      purpose: str,
      repository: str,
      org: str,
      name: str,
      page: str,
    },
    load: async () =>
      (require("./setup/verbs.js") as typeof import("./setup/verbs.js"))
        .setupAppAcceptVerb,
  },
  "setup repo": {
    summary: "one script that sets up a repository's cloud agent sessions",
    usage: [SETUP_REPO, SETUP_REPO_REMOVE, SETUP_REPO_PRINT],
    options: {
      name: str,
      devcontainer: str,
      port: strs,
      script: str,
      "no-check": bool,
      "pull-request": bool,
      remove: bool,
      print: bool,
      write: bool,
      ...JSON_FLAG,
    },
    load: async () =>
      (require("./setup/repo.js") as typeof import("./setup/repo.js"))
        .setupRepoVerb,
  },
  "setup fleet": {
    summary: "several repositories in one HQ",
    usage: [SETUP_FLEET],
    options: { ...INIT_FLEET_OPTIONS, write: bool, ...JSON_FLAG },
    load: async () =>
      (require("./setup/fleet.js") as typeof import("./setup/fleet.js"))
        .setupFleetVerb,
  },
  "setup host": {
    summary: "your own server, one resumable run",
    usage: [SETUP_HOST],
    options: BOOTSTRAP_OPTIONS,
    load: async () =>
      (require("./setup/verbs.js") as typeof import("./setup/verbs.js"))
        .bootstrapVerb,
  },
  "team list": {
    summary: "who may hold a pod",
    usage: [TEAM],
    options: { fleet: str, ...JSON_FLAG },
    load: async () =>
      (require("./fleet/team.js") as typeof import("./fleet/team.js"))
        .teamListVerb,
  },
  "team add": {
    summary: "let a GitHub login hold a pod",
    usage: [TEAM],
    options: { fleet: str, write: bool, ...JSON_FLAG },
    load: async () =>
      (require("./fleet/team.js") as typeof import("./fleet/team.js"))
        .teamAddVerb,
  },
  "team remove": {
    summary: "take a login out of the fleet file",
    usage: [TEAM],
    options: { fleet: str, write: bool, ...JSON_FLAG },
    load: async () =>
      (require("./fleet/team.js") as typeof import("./fleet/team.js"))
        .teamRemoveVerb,
  },
  bootstrap: {
    summary: "one resumable run from nothing to a host",
    usage: [BOOTSTRAP],
    options: BOOTSTRAP_OPTIONS,
    load: async () =>
      (require("./setup/verbs.js") as typeof import("./setup/verbs.js"))
        .bootstrapVerb,
  },
  "setup plan": {
    summary: "which credentials the host still needs, and who acts",
    usage: [SETUP_PLAN],
    options: { ...HOST, ...JSON_FLAG },
    load: async () =>
      (require("./setup/verbs.js") as typeof import("./setup/verbs.js"))
        .setupPlanVerb,
  },
  "secrets import": {
    summary:
      "store the host's secrets from a NAME=value file or the environment",
    usage: [S_IMPORT, S_IMPORT_FROM_ENV],
    options: {
      ...HOST,
      "env-file": str,
      "from-env": bool,
      map: str,
      "dry-run": bool,
      overwrite: bool,
      mint: bool,
    },
    load: async () =>
      (require("./secrets-verbs.js") as typeof import("./secrets-verbs.js"))
        .secretsImportVerb,
  },
  "secrets list": {
    summary:
      "the secret names the host's provider holds, and how old each value is",
    usage: [S_LIST],
    options: { ...HOST, ...JSON_FLAG, stale: str, strict: bool },
    load: async () =>
      (require("./secrets-verbs.js") as typeof import("./secrets-verbs.js"))
        .secretsListVerb,
  },
  "secrets schema": {
    summary: "the host's credential names as a varlock .env.schema",
    usage: [S_SCHEMA],
    options: { ...HOST },
    load: async () =>
      (require("./secrets-verbs.js") as typeof import("./secrets-verbs.js"))
        .hostSecretsSchemaVerb,
  },
  "state key": {
    summary: "a new age identity for the place a host's state is carried to",
    usage: [STATE_KEY],
    options: { out: str },
    load: async () =>
      (require("./state/verbs.js") as typeof import("./state/verbs.js"))
        .stateKeyVerb,
  },
  "state export": {
    summary: "the host's state and secret store as one sealed file",
    usage: [STATE_EXPORT],
    options: { ...HOST, recipient: strs, out: str },
    load: async () =>
      (require("./state/verbs.js") as typeof import("./state/verbs.js"))
        .stateExportVerb,
  },
  "state import": {
    summary: "a sealed state file written into the host's backend here",
    usage: [STATE_IMPORT],
    options: { ...HOST, in: str, identity: str, "identity-env": str },
    load: async () =>
      (require("./state/verbs.js") as typeof import("./state/verbs.js"))
        .stateImportVerb,
  },
  "state move": {
    summary:
      "the host's state from its backend to another, and the spec rewritten",
    usage: [STATE_MOVE],
    options: {
      ...HOST,
      to: str,
      account: str,
      region: str,
      "state-bucket": str,
    },
    load: async () =>
      (require("./state/verbs.js") as typeof import("./state/verbs.js"))
        .stateMoveVerb,
  },
  "infra diff": {
    summary:
      "the steps a deploy of the stage would take, and any policy violation",
    usage: [INFRA_DIFF],
    options: INFRA_PLAN_OPTIONS,
    load: async () =>
      (require("./infra/verbs.js") as typeof import("./infra/verbs.js"))
        .infraDiffVerb,
  },
  "infra deploy": {
    summary: "apply the stage when its diff passes the policy",
    usage: [INFRA_DIFF],
    options: {
      ...INFRA_PLAN_OPTIONS,
      approve: str,
      "env-out": str,
      "env-format": str,
      "outputs-out": str,
    },
    load: async () =>
      (require("./infra/verbs.js") as typeof import("./infra/verbs.js"))
        .infraDeployVerb,
  },
  "infra remove": {
    summary: "delete everything the stage created, its data included",
    usage: [INFRA_REMOVE],
    options: {
      config: str,
      stage: str,
      confirm: str,
      "with-secrets": bool,
      policy: str,
    },
    load: async () =>
      (require("./infra/verbs.js") as typeof import("./infra/verbs.js"))
        .infraRemoveVerb,
  },
  "infra unlock": {
    summary: "clear the stage's state lock",
    usage: [INFRA_UNLOCK],
    options: { config: str, stage: str, yes: bool, confirm: str },
    load: async () =>
      (require("./infra/verbs.js") as typeof import("./infra/verbs.js"))
        .infraUnlockVerb,
  },
  "infra token-check": {
    summary:
      "is the state token this repository's state account's, and no wider",
    usage: [INFRA_TOKEN_CHECK],
    options: { config: str, stage: str, ...JSON_FLAG },
    load: async () =>
      (require("./infra/verbs.js") as typeof import("./infra/verbs.js"))
        .infraTokenCheckVerb,
  },
  "infra worker inspect": {
    summary: "what the Cloudflare account holds for the Workers",
    usage: [INFRA_WORKER],
    options: {
      config: str,
      stage: str,
      ...JSON_FLAG,
      only: str,
      account: str,
      "account-secret": str,
      "token-secret": str,
    },
    load: async () =>
      (require("./infra/verbs.js") as typeof import("./infra/verbs.js"))
        .infraWorkerInspectVerb,
  },
  "infra previews": {
    summary: "the app's preview stages and their age",
    usage: [INFRA_PREVIEWS],
    options: {
      config: str,
      ...JSON_FLAG,
      expired: bool,
      remove: bool,
      yes: bool,
    },
    load: async () =>
      (require("./infra/verbs.js") as typeof import("./infra/verbs.js"))
        .infraPreviewsVerb,
  },
  "infra stage": {
    summary: "what a stage is (listed or preview, protected or not)",
    usage: [INFRA_STAGE],
    options: { config: str, stage: str, "pull-request": str },
    load: async () =>
      (require("./infra/verbs.js") as typeof import("./infra/verbs.js"))
        .infraStageVerb,
  },
  "infra static-contract": {
    summary: "the static-site toolkit's contract from the config",
    usage: [INFRA_STATIC],
    options: { config: str, out: str },
    load: async () =>
      (require("./infra/verbs.js") as typeof import("./infra/verbs.js"))
        .infraStaticContractVerb,
  },
  "infra drift": {
    summary: "compare the stage's cloud state with the program",
    usage: [INFRA_DRIFT],
    options: { ...INFRA_PLAN_OPTIONS, "summary-out": str },
    load: async () =>
      (require("./infra/verbs.js") as typeof import("./infra/verbs.js"))
        .infraDriftVerb,
  },
  "infra secrets set": {
    summary: "store a secret of one stage (value on stdin)",
    usage: [IS_SET],
    options: { config: str, stage: str, "if-absent": bool, "all-stages": bool },
    load: async () =>
      (require("./infra/verbs.js") as typeof import("./infra/verbs.js"))
        .infraSecretsSetVerb,
  },
  "infra secrets get": {
    summary: "write one stored value to a 0600 file",
    usage: [IS_GET],
    options: { config: str, stage: str, out: str },
    load: async () =>
      (require("./infra/verbs.js") as typeof import("./infra/verbs.js"))
        .infraSecretsGetVerb,
  },
  "infra secrets check": {
    summary: "the declared secrets the stage lacks",
    usage: [IS_CHECK],
    options: { config: str, stage: str, ...JSON_FLAG },
    load: async () =>
      (
        require("./infra/secrets-verbs.js") as typeof import("./infra/secrets-verbs.js")
      ).infraSecretsCheckVerb,
  },
  "infra secrets ensure": {
    summary: "store what the secrets block declares",
    usage: [IS_ENSURE],
    options: {
      config: str,
      stage: str,
      "values-file": str,
      "all-stages": bool,
    },
    load: async () =>
      (
        require("./infra/secrets-verbs.js") as typeof import("./infra/secrets-verbs.js")
      ).infraSecretsEnsureVerb,
  },
  "secrets rotate": {
    summary: "mint a fresh gateway secret into the provider",
    usage: [S_ROTATE],
    options: { ...HOST, yes: bool, overlap: bool, finish: bool },
    load: async () =>
      (require("./secrets-verbs.js") as typeof import("./secrets-verbs.js"))
        .secretsRotateVerb,
  },
  init: {
    summary: "scaffold the files a repository owns",
    usage: [INIT],
    options: {
      dir: str,
      name: str,
      zone: str,
      static: bool,
      profile: str,
      account: str,
      ref: str,
      release: str,
      standards: str,
    },
    load: async () =>
      (require("./init-verbs.js") as typeof import("./init-verbs.js")).initVerb,
  },
  "init host": {
    summary: "write a host spec for a kind of host",
    usage: [INIT_HOST],
    options: INIT_HOST_OPTIONS,
    load: async () =>
      (require("./init-verbs.js") as typeof import("./init-verbs.js"))
        .initHostVerb,
  },
  "init fleet": {
    summary: "write the fleet file of a host that gives each engineer a pod",
    usage: [INIT_FLEET],
    options: INIT_FLEET_OPTIONS,
    load: async () =>
      (require("./init-verbs.js") as typeof import("./init-verbs.js"))
        .initFleetVerb,
  },
  "init workflow": {
    summary: "write the host's workflow, pinned to this engine's release",
    usage: [INIT_WORKFLOW],
    options: { dir: str, host: str, ref: str, release: str },
    load: async () =>
      (require("./init-verbs.js") as typeof import("./init-verbs.js"))
        .initWorkflowVerb,
  },
  "init devcontainer": {
    summary: "write .devcontainer/devcontainer.json",
    usage: [INIT_DEVCONTAINER],
    options: {
      dir: str,
      name: str,
      image: str,
      "image-namespace": str,
      port: strs,
      postgres: bool,
      engine: str,
    },
    load: async () =>
      (require("./init-verbs.js") as typeof import("./init-verbs.js"))
        .initDevcontainerVerb,
  },
  "repo new": {
    summary: "a new repository next to the HQ, with every feature",
    usage: [REPO_NEW],
    options: {
      profile: str,
      fleet: str,
      owner: str,
      ref: str,
      release: str,
      standard: str,
      standards: str,
      "workspace-root": str,
      write: bool,
      ...JSON_FLAG,
    },
    load: async () =>
      (require("./init-verbs.js") as typeof import("./init-verbs.js"))
        .repoNewVerb,
  },
  "standard check": {
    summary: "does a repository's tree follow its standard",
    usage: [STD_CHECK],
    options: { ...STANDARD_OPTIONS, strict: bool, ...JSON_FLAG },
    load: async () =>
      (require("./standard/verbs.js") as typeof import("./standard/verbs.js"))
        .standardCheckVerb,
  },
  "standard sync": {
    summary: "the files the standard starts a repository with",
    usage: [STD_SYNC],
    options: {
      ...STANDARD_OPTIONS,
      name: str,
      ref: str,
      release: str,
      write: bool,
      ...JSON_FLAG,
    },
    load: async () =>
      (require("./standard/verbs.js") as typeof import("./standard/verbs.js"))
        .standardSyncVerb,
  },
  "standard new": {
    summary: "a new unit that already follows the contract",
    usage: [STD_NEW],
    options: { ...STANDARD_OPTIONS, ref: str, release: str },
    load: async () =>
      (require("./standard/verbs.js") as typeof import("./standard/verbs.js"))
        .standardNewVerb,
  },
  "standard adopt": {
    summary: "the plan for an existing tree",
    usage: [STD_ADOPT],
    options: { ...STANDARD_OPTIONS, ...JSON_FLAG },
    load: async () =>
      (require("./standard/verbs.js") as typeof import("./standard/verbs.js"))
        .standardAdoptVerb,
  },
  doctor: {
    summary:
      "do a repository's files agree; the skew report, and a host's readiness",
    usage: [DOCTOR_DIR, DOCTOR],
    options: {
      dir: str,
      stage: str,
      fleet: str,
      ...HOST,
      strict: bool,
      ...JSON_FLAG,
    },
    load: async () =>
      (require("./doctor-verbs.js") as typeof import("./doctor-verbs.js"))
        .doctorVerb,
  },
  try: {
    summary: "HQ on this machine, in one command",
    usage: [TRY, TRY_SHELL, TRY_DOWN],
    options: {
      port: str,
      setup: str,
      run: str,
      serves: str,
      verbose: bool,
    },
    load: async () => {
      const m = require("./try.js") as typeof import("./try.js");
      return (ctx) => m.tryVerb(ctx);
    },
  },
  "try shell": {
    summary: "a shell in the trial's container",
    usage: [TRY_SHELL],
    options: {},
    load: async () => {
      const m = require("./try.js") as typeof import("./try.js");
      return (ctx) => m.tryShellVerb(ctx);
    },
  },
  "try down": {
    summary: "remove the trial",
    usage: [TRY_DOWN],
    options: { yes: bool, verbose: bool },
    load: async () => {
      const m = require("./try.js") as typeof import("./try.js");
      return (ctx) => m.tryDownVerb(ctx);
    },
  },
  profiles: {
    summary: "the host profiles, as data",
    usage: [PROFILES],
    options: { ...JSON_FLAG },
    load: async () =>
      (require("./profiles-verb.js") as typeof import("./profiles-verb.js"))
        .profilesVerb,
  },
  where: {
    summary: "what this place can do, and which place to use",
    usage: [WHERE],
    options: { ...HOST, ...JSON_FLAG, "skip-hosts": bool },
    load: async () =>
      (require("./where-verb.js") as typeof import("./where-verb.js"))
        .whereVerb,
  },
  version: {
    summary: "the engine's release",
    usage: [VERSION],
    options: {},
    load: async () => versionVerb,
  },
};
/* oxlint-enable typescript/no-require-imports */

/** The lines `help` ends with. */
export const USAGE_FOOTER = FOOTER;
