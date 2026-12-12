import { ActionNeededError } from "./action-needed.js";
import {
  APP_PAGE_DEFAULT,
  APP_PURPOSE_NAMES,
  describePermissions,
  purposePermissions,
  resolveAppPurpose,
  setupAppAccept,
  setupAppLink,
  signInAppAccept,
  signInAppLink,
} from "./host/github-app-setup.js";
import {
  SEAL_PAGE_DEFAULT,
  inboxAccept,
  inboxOpen,
  parseSealReturn,
  sealLink,
} from "./host/inbox.js";
import {
  FLEET_DIR,
  FLEET_FILE,
  fleetFileIn,
  resolveFleetFile,
} from "./fleet/fleet-file.js";
import type { FetchLike } from "./providers/ingress/cloudflare-tunnel.js";
import { validateFile } from "./validate.js";
import { renderVarlockSchema } from "./varlock-schema.js";
import { GITHUB_LOGIN_PATTERN } from "./schema/refs.js";
import { isHostRefForm } from "./hostref.js";
import {
  applyStrict,
  doctor,
  renderDoctor,
  type DoctorReport,
} from "./doctor.js";
import { fleetDoctor, repoDoctor } from "./repo-doctor.js";
import { buildStaticContract } from "./infra/static-contract.js";
import { PROFILES, initRepo, renderInit, toolkitVersion } from "./init.js";
import {
  initHost,
  manualDnsRecords,
  renderInitHost,
  type InitHostOptions,
} from "./init-host.js";
import {
  initFleet,
  renderInitFleet,
  type InitFleetOptions,
} from "./init-fleet.js";
import {
  initDevcontainer,
  renderInitDevcontainer,
} from "./init-devcontainer.js";
import { importSecrets, renderImport } from "./secrets-import.js";
import { renderSetupPlan, setupPlan } from "./setup/plan.js";
import {
  checkTailnetPolicy,
  renderPolicyCheck,
  renderTailnetPolicy,
  tailnetPolicyForTeams,
} from "./setup/tailnet-policy.js";
import {
  BootstrapError,
  renderBootstrap,
  runBootstrap,
} from "./setup/bootstrap.js";
import { applyStandardStrict, renderStandard } from "./standard/check.js";
import { initStandard } from "./standard/init.js";
import { listStandards, standardSearchDirs } from "./standard/load.js";
import { standardContext, standardRun } from "./standard/run.js";
import {
  renderAdopt,
  renderSync,
  standardAdopt,
  standardNewUnit,
  standardSync,
} from "./standard/sync.js";
import {
  appSecretNames,
  buildManifest,
  checkInstallations,
  exchangeManifestCode,
  GITHUB_WEB,
  githubApiBase,
  newAppUrl,
  renderInstallations,
  renderStored,
  storeApp,
  waitForManifestCode,
  type HandoffOptions,
} from "./setup/github-app.js";
import {
  bumpIncomplete,
  openBumpPrs,
  planBump,
  renderBump,
  restGithub,
  applyLocalBump,
  planLocalBump,
} from "./fleet/bump.js";
import {
  fleetStatus,
  renderFleetStatus,
  type FleetStatus,
} from "./container/fleet-status.js";
import {
  fetchTextVia,
  fleetSync,
  FleetSyncError,
  type FleetSyncResult,
} from "./container/fleet-sync.js";
import type { HostSpec } from "./schema/host.js";
import {
  planContainer,
  planPod,
  podOutline,
  renderPlanText,
  renderPodOutlineText,
} from "./plan.js";
import * as fs from "node:fs";
import * as path from "node:path";
import * as yaml from "yaml";
import {
  defaultDeps,
  hostConverge,
  hostDiagnostics,
  hostTrust,
  hostDown,
  hostPlan,
  hostSpecPath,
  hostUp,
  loadHostSpec,
  secretsProvider,
  resourcesDestroy,
  secretsList,
  mintMissingGatewaySecrets,
  secretsRotate,
  secretsSet,
  stateBackend,
  openState,
  tailnetCleanup,
  tailnetPolicyOf,
  type HostEngineDeps,
  type HostVerbOptions,
} from "./host/engine.js";
import {
  parsePerDeveloperSecretName,
  perDeveloperSecretName,
} from "./container/egress.js";
import { parseFleetText } from "./fleet/read.js";
import {
  describeCollision,
  findCollisions,
  readFleetFacts,
  type FleetFacts,
} from "./fleet/collisions.js";
import { normaliseRepoUrl } from "./schema/fleet.js";
import { edgeAccountFromEnv } from "./providers/edge-account.js";
import { fleetHqVerb, isHqVerb } from "./fleet/verbs.js";
import { renderRepoNew, repoNew } from "./repo-new.js";
import { renderDiscoveryLine } from "./fleet/discover.js";
import { isWorkspaceEntry, type FleetPolicy } from "./schema/fleet.js";
import { sizePods } from "./container/admission.js";
import { podFixedMemoryMib } from "./container/compose.js";
import {
  assertStateOutlivesRun,
  encodeSecretName,
  infraForHost,
  rootOutputs,
} from "./infra/index.js";
import { wrapValue } from "./infra/secrets.js";
import {
  diffWithPolicy,
  loadDefinition,
  openRepoInfra,
  programEnv,
} from "./infra/repo.js";
import { CONFIG_FILE } from "./repo-files.js";
import { classifyStage } from "./index.js";
import { detectDrift, renderDrift, renderDriftSummary } from "./infra/drift.js";
import type { SstRunner } from "./infra/driver.js";
import { writeEnvFile, writeSecretFile } from "./infra/env-file.js";
import { heldSecretNames, preflightSecrets } from "./infra/secrets-schema.js";
import { secretsSchemaVerb } from "./infra/secrets-verbs.js";
import { assertNoSecretOutputs, renderViolations } from "./infra/policy.js";
import { ProtectedStageError, removeStage } from "./infra/remove.js";
import { applyDrift, readDriftDir } from "./container/fleet-drift.js";
import {
  infraPreviewsVerb,
  infraTokenCheckVerb,
  infraUnlockVerb,
  infraWorkerInspectVerb,
} from "./infra/verbs.js";
import { defaultTailscaleCli, type TailscaleCli } from "./host/tailnet.js";
import { readGatewayConnect } from "./host/connect.js";
import { ciAuditVerb } from "./ci/verb.js";
import { replicatorVerb } from "./replicator.js";
import { defaultContainerDeps, type ContainerDeps } from "./container/deps.js";
import { loadContainerInput, type ContainerVerb } from "./container/input.js";
import {
  checkPodBrokerAccess,
  isPodInput,
  provision,
  provisionPod,
  purge,
  purgePod,
  selectPod,
  sync,
  syncPod,
  teardown,
  teardownPod,
} from "./container/lifecycle.js";

/**
 * The `orchestrator` CLI. Verb surface:
 *
 *   validate [factory.yml|devcontainer.json]  a fleet file or a devcontainer.json (needs --host)
 *   validate [factory.yml] --against <factory.yml>...  the cross-fleet check: two teams on one account (fleet/collisions.ts)
 *   plan [manifest] --user <login>            real (renders what provision would do; a POD fleet reads its
 *                                             members' files online — `--offline` prints the outline)
 *   plan host <id>                            real: gated preview, no apply
 *   host up|converge --host <id> [--fleet]    real: host/engine.ts — the fleet file names the
 *                                             repository whose push access admits people to gateway
 *   host down --host <id>                     real: host/engine.ts
 *   container provision|sync|teardown|purge   real: container/lifecycle.ts
 *   container access-check                    read-only pod broker preflight
 *   container select                          real: the pod's public repo, container/lifecycle.ts
 *   resources destroy --host H --name N       real: the ONLY path that empties + deletes a bucket
 *   secrets rotate NAME --host H [--yes]      mints a gateway secret, writes it via the provider's set; prints the converge to run
 *   secrets set NAME --host H [--developer L] real: writes to the host's secrets provider; value on stdin;
 *                                             --developer writes the per-developer name NAME__<LOGIN> (egress.ts)
 *   secrets inbox open --host H (--name N,..|--missing) --return R  real: a one-time key in the host's store; prints the seal link
 *   secrets inbox accept --host H             real: the sealed file the page's Send committed to the HQ, opened with that key, stored, key burned
 *   setup app link|accept                     a release App (replicator, release) with one approval: host/github-app-setup.ts
 *   secrets list --host H                     the NAMES the provider holds (never a value); NAME__LOGIN rows
 *                                             shown as "NAME (developer LOGIN)"
 *   doctor [factory.yml] [--host <id>]        the offline SKEW report
 *   fleet bump --to <release> [--open-prs]    move every repository's engine pins to a release (fleet/bump.ts)
 *   fleet list|clone|exec|run                 the HQ and the checkouts next to it (fleet/verbs.ts)
 *   repo new <name> [--profile] [--write]     a new repository next to the HQ, with every feature, and its fleet entry (repo-new.ts)
 *   doctor --dir <repo> | --fleet <factory.yml>  do the files agree (repo-doctor.ts)
 *   init [--dir <repo>] [--static] [--ref <sha>]  scaffold the files a repository owns (init.ts)
 *   standard check [--dir <repo>]             does the tree follow its standard (standard/)
 *   ci audit [--workflow …] [--runs n]        where CI time goes, per job at p50/p95 (ci/audit.ts)
 *
 * An unknown verb exits 2 with the usage, so a caller workflow wired against a verb that
 * does not exist fails loudly rather than "succeeding" at nothing.
 *
 * The argument parser is ~40 lines on purpose: the surface is fixed, every
 * flag is `--name value` or `--flag`, and a dependency here is a dependency
 * the composite action installs on every customer runner.
 */

export interface ParsedArgs {
  positional: string[];
  flags: Record<string, string | true>;
}

export function parseArgs(argv: string[]): ParsedArgs {
  const positional: string[] = [];
  const flags: Record<string, string | true> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--") {
      positional.push(...argv.slice(i + 1));
      break;
    }
    if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      if (eq !== -1) {
        flags[a.slice(2, eq)] = a.slice(eq + 1);
      } else {
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith("--")) {
          flags[a.slice(2)] = next;
          i++;
        } else {
          flags[a.slice(2)] = true;
        }
      }
    } else {
      positional.push(a);
    }
  }
  return { positional, flags };
}

/**
 * Every value of a flag given more than once (`--repo a --repo b`, `--repo=a`):
 * `parseArgs` keeps the last one, which is right for every flag but the few that
 * repeat. A bare flag with no value yields nothing.
 */
export function flagValues(argv: string[], name: string): string[] {
  const out: string[] = [];
  const long = `--${name}`;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--") break;
    if (a === long) {
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith("--")) {
        out.push(next);
        i++;
      }
    } else if (a.startsWith(`${long}=`)) out.push(a.slice(long.length + 1));
  }
  return out;
}

/** `flagValues`, each value also split at commas and trimmed: `--repo a,b --repo c` is three. */
function listFlag(argv: string[], name: string): string[] {
  return flagValues(argv, name)
    .flatMap((v) => v.split(","))
    .map((v) => v.trim())
    .filter((v) => v !== "");
}

const USAGE = `usage: orchestrator <verb> [args]

  validate [${FLEET_FILE}|devcontainer.json] [--host <ref>] [--offline] [--json]
                                                   a fleet file (docs/fleet.md), or a
                                                   .devcontainer/devcontainer.json (its host is --host's)
  validate [${FLEET_FILE}] --against <other ${FLEET_FILE}>... [--json]
                                                   two or more teams on one cloud account, tailnet or zone: reads the
                                                   fleet files (and the host specs they name, no repository from GitHub)
                                                   and refuses what they cannot share, naming both files and the field
                                                   of each: the pod project, the tailnet device, public names, the state
                                                   stack, host names and the gateway cluster prefix and key (exit 1 on
                                                   a clash; --against repeats, every pair is compared)
  validate [${FLEET_FILE}] --siblings [--workspace-root <dir>] [--host <ref>] [--json]
                                                   the same fleet check, each repository's dev-container file read from
                                                   its checkout (next to the fleet file, ../<name>, unless the layout says another place) instead of from GitHub:
                                                   the check for a change that spans repositories; one not checked out
                                                   is an error that names it (fleet clone fetches it)
  plan [${FLEET_FILE}|devcontainer.json] --user <login> [--host <ref>] [--entry <owner/name>] [--offline] [--json]
                                                   a devcontainer.json: the developer's container;
                                                   a POD fleet: the developer's pod (members, ssh ports, workspaces,
                                                   the selection, the union of hostnames, the summed hostRequirements)
                                                   — read online; --offline prints the outline with a note
  plan host <id>                                   gated preview of the host stack (no apply)
  plan host <id> --pods <n> [--fleet ${FLEET_FILE}]  what n pods of the fleet's shape need against the host's
                                                   memory and its \`pods\` limits (nothing is planned)
  host up|converge --host <id> [--fleet ${FLEET_FILE}] [--sysbox]
                                                   a host with a \`gateway:\` block admits the people who can
                                                   push any repository of the fleet (default ./${FLEET_FILE})
  host diagnostics --host <id>                  read-only Tunnel/Traefik/gateway logs
  host trust --host <id> [--fingerprint SHA256:…]
                                                   record the host's ssh host key in place of the recorded one
                                                   (after a rebuild; a changed key is refused until then)
  host down --host <id> [--dry-run]
   tailnet cleanup --host <id> --names <name,...>  exact operator-selected registrations only
  container provision --host <id> --user <login> [--repo ${FLEET_FILE}] [--entry <owner/name>]
  container access-check --host <id> --user <login> [--repo ${FLEET_FILE}] [--entry <owner/name>]
                                                   read-only broker preflight; does not change the pod
  container sync --host <id> --user <login> [--repo ${FLEET_FILE}] [--entry <owner/name>] [--branch <name>]
  container teardown|purge --host <id> --user <login> [--repo ${FLEET_FILE}] [--entry <owner/name>] [--by <admin>]
  container select --host <id> --user <login> --repo ${FLEET_FILE} --entry <owner/name>
                                             (--repo: a devcontainer.json or a fleet file — then
                                              --entry names the fleet entry; --by: offboarding, as an org admin)
  On a fleet with a \`pod:\` block (the developer's POD), the container verbs act on the WHOLE pod:
    container provision --host <id> --user <login> --repo ${FLEET_FILE} [--entry <owner/name>]
                                                   every enabled repo the user may hold; --entry is the member to
                                                    SELECT (the apex + :22), not a filter; a single container
                                                    found under the pod's name REFUSES (remove
                                                   it manually first)
    container select --host <id> --user <login> --repo ${FLEET_FILE} --entry <owner/name>
                                                   move the apex and :22 to that member (--entry required; every
                                                   member keeps running)
    container sync --host <id> --user <login> --repo ${FLEET_FILE} [--entry <owner/name>] [--branch <name>]
                                                   one member with --entry, every member without
    container teardown|purge --host <id> --user <login> --repo ${FLEET_FILE} [--by <admin>]
                                                   the whole pod (--entry refused: remove the repo from the fleet and
                                                   run fleet sync); purge alone removes volumes
  replicator export --rev <tag|commit> --tag <tag> --owner <login> [--owner-name <name>] --api-origin <https origin> [--value <key>=<literal>]… [--manifest <file>] --out <dir>
                                                   the public copy of a release for one owner, built from the revision with git
                                                   (never the working tree): the manifest classifies every tracked file, an
                                                   identity of this repository becomes the owner's; prints the tree's hash
  replicator check <dir> [--source <repo>] [--target-owner <login>] [--allow-value <literal>]… [--manifest <file>] [--run [--keep-going]] [--all] [--json <file>]
                                                   the leak gate: refuses a copy that names this repository's own identities,
                                                   carries a credential, points at a path it lacks or leaves a file of this
                                                   deployment in; --allow-value lifts exactly one literal the target declares
                                                   (a domain, a project), for this copy only; --run then runs the copy's own checks
  replicator notes --tag <tag> [--rev <commit>] [--owner <login>] [--allow-value <literal>]… [--manifest <file>] --out <file>
                                                   the release notes of a tag: the conventional subjects since the previous release,
                                                   each checked, a subject that names an identity dropped
  replicator publish --dir <export> --tag <tag> --remote <url> [--mode push|branch] [--notes <file>] [--owner <login>] [--allow-value <literal>]… [--manifest <file>] [--dry-run]
                                                   one release commit (and the tag) on the target repository's main, or on
                                                   upgrade/<tag> with --mode branch; a tag already published is left alone;
                                                   the token is CN_PUBLISH_TOKEN, read by a credential helper, never an argument
  ci audit [--workflow ci.yml[,…]] [--runs <n>] [--repo <owner/name>] [--branch <name>] [--event <name>] [--fixture <file>] [--json]
                                                   where a CI job's time goes, at p50 and p95: waiting, setup and running per job,
                                                   and the slowest steps (docs/ci-speed.md); reads the repository's completed
                                                   runs with GITHUB_TOKEN (actions: read), changes nothing
  fleet bump --to <release> [--fleet ${FLEET_FILE}] [--repos <owner/name,…>] [--open-prs] [--widen-range]
                                                   move every repository's engine pins (caller workflows: uses:, orchestrator_ref,
                                                   ENGINE_REF/TOOLKIT_REF, engine_ref; the root package.json's dependency on a
                                                   folder of the engine repository) to a release's commit; a dry run listing
                                                   every file and pin unless --open-prs, which opens one branch and one pull
                                                   request per repository with your own token (a moved dependency pin still
                                                   needs pnpm install for the lockfile)
  fleet bump --to <release> --dir <checkout> [--write] [--sha <commit>] [--widen-range]
                                                   the same for ONE checkout, read from disk: a dry run unless --write, which
                                                   rewrites the files in place (then: pnpm install, the repository's checks,
                                                   push); --sha skips resolving the tag through GitHub
  fleet list [--fleet ${FLEET_FILE}] [--workspace-root <dir>] [--json]
                                                   the fleet file's repositories as the HQ (the one that
                                                   holds the fleet file) sees them: name, kind, ref, the checkout's path
                                                   next to it (../<name>; . for the HQ's own entry; the layout may say another place: docs/fleet.md), whether it is
                                                   checked out, its rules files and its worker; reads the file and the
                                                   disk only. With no fleet file: one line saying how to make one, exit 2
  fleet workspace --write <file>.code-workspace [--force] [--fleet ${FLEET_FILE}] [--workspace-root <dir>]
                                                   write a multi-root editor workspace file: the HQ and each checked-out
                                                   repository as a folder, paths relative to the file; never written by
                                                   anything else, and an existing file is kept unless --force
  fleet clone [--fleet ${FLEET_FILE}] [--workspace-root <dir>] [--repos <name,…>] [--pull] [--json]
                                                   git clone every missing repository next to the HQ with
                                                   your own git access; a directory that exists is never touched;
                                                   --pull runs git pull --ff-only in the ones that are there
  fleet exec [--fleet ${FLEET_FILE}] [--workspace-root <dir>] [--repos <name,…>] [--max <n>] [--include-hq] [--allow-absent] [--json] -- <command> [args…]
                                                   run one command (an argument list, never a shell string) in every
                                                   checked-out repository next to the HQ, --max at a time (default 4);
                                                   exit 1 if one fails or one is not checked out (--allow-absent: a repository
                                                   that is not there is named and skipped, as in a task folder)
  fleet run --task <file> [--skill <name>] [--fleet ${FLEET_FILE}] [--workspace-root <dir>] [--repos <name,…>] [--agent <worker>] [--max <n>] [--include-hq] [--allow-absent] [--dry-run] [--json]
                                                   start one worker per repository, in its checkout, with a prompt made of
                                                   the HQ's worker rules (agents.rules), the skill's SKILL.md when
                                                   --skill names one (.agents/skills/<name>) and the task file; the worker
                                                   is the command the fleet file's agents: block names (--agent, else the
                                                   entry's agent, else agents.default); prompts and logs are kept under
                                                   .orchestrator/agents/<run id>/; --dry-run starts nothing and prints each
                                                   directory and exact command; exit 1 if a worker fails
  fleet sync --host <id> [--fleet ${FLEET_FILE}]     converge every container on the host from the fleet
  fleet status [--host <id>] [--fleet ${FLEET_FILE}] [--offline] [--no-records] [--drift-dir <dir>] [--json]
                                                   every entry: owner, kind, sha, explicit or discovered, and from the
                                                   host's pod records how many pods hold it and when they last synced;
                                                   reads only (--offline: the file alone; --no-records: no host);
                                                   --drift-dir adds each repository's last drift result per stage from
                                                   a directory of <owner>__<repo>__<stage>.md summaries
  resources destroy --host <id> --name <resource>
  secrets inbox open --host <id> (--name <NAME>[,<NAME>…] | --missing) --return <owner/repo[@branch]> [--page <https url>]
                                                   store a one-time key and print the seal link: one tap on a phone opens the seal page with a
                                                   field for each name. The page seals in the browser and its Send button opens GitHub's new-file
                                                   form for .hq/inbox/<host>/<key id>.sealed in the HQ repository --return names (branch main
                                                   unless named). --missing names every console credential the host still needs
  secrets inbox accept --host <id>                 no input: read the file Send committed, for the open key; store its values (all or none) and
                                                   burn the key (one use). A file for an older key is reported as stale and never opened
  secrets set <NAME> --host <id> [--developer <login>]
                                                   value read from stdin; --developer stores it as the developer's
                                                   own (NAME__<LOGIN>: a perDeveloper egress secret reads only that)
  setup tailnet-policy --host <id> [--ports <a-b>] [--check]
                                                   print the tailnet policy fragment the host spec implies (people reach pods;
                                                   nothing starts from the host or a pod); --check reads the live policy and
                                                   fails while a rule lets the host or a pod open a connection. Never writes it
  setup tailnet-policy [${FLEET_FILE}] --against <other ${FLEET_FILE}>... [--ports <a-b>] [--check]
                                                   several teams on one tailnet: one fragment where each team's group reaches only
                                                   that team's pods and the gateway nodes reach each other's cluster port; --check
                                                   reports each team's missing rule and any rule that crosses teams
  setup github-app --host <id> [--org <organisation>] [--name <app name>] [--print | --code <code>] [--port <n>] [--github-url <url>]
  setup github-app --host <id> --link [--org <organisation>] [--name <app name>] [--page <https url>]   the same App with no browser on this machine: prints one link
  setup github-app --host <id> --sealed            the sealed code the link's page shows, on stdin: exchange it and store the App
  setup app link --host <id> --purpose <purpose> --repository <owner/name> [--org <organisation>] [--name <app name>] [--page <https url>]
                                                   a release App with one approval: verifies a stored one, else opens the inbox and prints the link.
                                                   replicator holds contents write, metadata read, workflows write, actions write;
                                                   release holds contents write, metadata read (docs/github-apps.md)
  setup app accept --host <id> --purpose <purpose> --repository <owner/name> [...]   the sealed code on stdin: exchange it, store <purpose>AppId and <purpose>AppPrivateKey, verify
  setup github-app --host <id> --check [--fleet <${FLEET_FILE}>]   is the stored App installed on every repository the fleet lists (exit 1 if not)
                                                   create the ONE GitHub App the host's gateway acts as, from the host spec: prints
                                                   a link to a page on this machine, you approve the App on GitHub, and its id, key
                                                   and sign-in client are stored under the names the spec reads (names only printed).
                                                   --print shows what would be asked for and changes nothing; --code takes the
                                                   one-time code yourself (a machine with no browser)
  bootstrap --host <id> [--approve <digest>] [--json] [init host and init fleet flags]
                                                   one resumable run from nothing to a host: writes the missing host and
                                                   fleet files from the flags you give, checks them, lists the credentials a
                                                   person must still give (names only), shows the host's plan with a digest,
                                                   and waits for --approve <digest>; the host itself is created by the
                                                   owner's own run, never from here. Remembers only a state and that digest
                                                   in .orchestrator/bootstrap/<host>.json; exit 0 once the host exists, 1 while
                                                   a person must act
  setup plan --host <id> [--json]                  which credentials the host still needs, where each comes from and who
                                                   acts (the engine, one browser approval, you); reads the spec and the
                                                   store's NAMES only, changes nothing; exit 1 while a required one is missing
  secrets import --host <id> --env-file <file> [--map <secret>=<VARIABLE>,…] [--dry-run] [--overwrite]
                                                   store every secret the host asks for that a private NAME=value file
                                                   holds (mode 600); prints names only; exit 1 if one is still missing
  secrets list --host <id>                         the names the provider holds (never a value)
  secrets schema --host <id>                       the host's credential names as a varlock .env.schema (names only)
  infra diff|deploy|remove --config <orchestrator.config.ts> --stage <stage> [--allow-destroy <name,…>] [--policy <${FLEET_FILE}>] [--import <name=id,…>] [--env-out <file> [--env-format shell|docker]] [--outputs-out <file>]
                                                   a repository's own environments: diff prints the steps and any
                                                   policy violation (it never applies); deploy applies only a diff
                                                   that passes the policy; remove tears the stage down;
                                                   --policy adds the organisation's rules from a fleet file
  infra unlock --config <orchestrator.config.ts> --stage <stage> (--yes | --confirm "unlock <stage>")
                                                   clear the stage's state lock, which a killed run leaves behind and
                                                   every later command then fails on; confirm that no run is using the stage
  infra token-check --config <orchestrator.config.ts> --stage <stage> [--json]
                                                   is the state token this repository's state account's, and no wider
                                                   (asks Cloudflare; exit 1 when it is refused; never prints the token)
  infra worker inspect --config <orchestrator.config.ts> --stage <stage> [--only <script,…>] [--account <id>] [--account-secret <NAME>] [--token-secret <NAME>] [--json]
                                                   read-only: what the Cloudflare account holds for the Workers today (each script's Durable Object
                                                   migration tag, compatibility date, classes and routes), the facts a wrangler-deployed Worker's
                                                   declaration is written from; names and tags only. Exit 1 when a --only name is not in the account
  infra previews --config <orchestrator.config.ts> [--expired] [--remove --yes] [--json]
                                                   the app's preview stages in the state bucket, their age against the
                                                   declared ttl; --remove --yes removes the expired ones through
                                                   the same path as infra remove (never a stage the pattern does not make)
  infra stage --config <orchestrator.config.ts> --stage <stage>   (what the stage is: a listed stage or a preview, protected or not; no credential)
  infra static-contract --config <orchestrator.config.ts> [--out <file>]
                                                   write the static-site toolkit's contract built from the config's static block (stdout without --out);
                                                   exit 3 when the config publishes no static site
  infra drift --config <orchestrator.config.ts> --stage <stage> [--policy <${FLEET_FILE}>] [--summary-out <file.md>]
                                                   refresh the stage's state from the cloud and compare it with the
                                                   program; never applies. Exit 0 clean, 2 drift (1 = the run failed)
  infra secrets set <NAME> [--if-absent] [--all-stages] --config <orchestrator.config.ts> --stage <stage>
                                                   store a secret of one stage (value on stdin)
  infra secrets get <NAME> --out <file> --config … --stage …
                                                   write one stored value to a 0600 file (masked, never printed)
  infra secrets check [--json] --config … --stage …
                                                   the secrets the config's secrets block requires but the stage lacks (names only; exit 1 if any)
  infra secrets ensure [--values-file <0600 file>] [--all-stages] --config … --stage …
                                                   store what the schema declares: given in the values file, else generated
                                                   (x-generate); a name already set is kept; never prints a value
                                                   infra diff and deploy run the same check before planning
  secrets rotate <NAME> --host <id> [--yes]        mint a fresh GATEWAY_BROKER_SECRET and write it to the provider
                                                   (never printed); it invalidates every pod's broker capability
                                                   and needs --yes
  init [--dir <repo>] [--name <app>] [--zone <dns zone>] [--profile static-site|worker|site-and-worker|<standard>] [--account <id>] [--ref <sha>] [--release <tag>] [--standards <dir>]
                                                   scaffold a repository's files: a dev-container file, orchestrator.config.ts
                                                   and the profile's files (a static contract, a Worker script);
                                                   --static is --profile static-site; a standard's name (repo, or one
                                                   of a set replica.json names, or --standards <dir>) adds the
                                                   standard's files, its rendered pipelines pinned to --ref and a
                                                   config declaring it; refuses to overwrite and lists what exists
  init host --profile own-server|aws|hetzner --id <id> --zone <dns zone> [--dir <repo>] [--email <contact>]
            [--address <ip> --ssh-user <login> --state local|aws|cloudflare] [--region <r> --hosted-zone <id> --instance-type <t>]
            [--account <id> --server-type <t> --location <l> --tag <tag>]
            [--gateway [--gateway-tag <release tag>]] [--image-namespace <registry/namespace>] [--private-images]
                                                   write hosts/<id>.yml for a kind of host: a server you already run
                                                   (any cloud), one AWS account, or the reference host; checked against
                                                   the schema, never overwrites, and lists the secrets still to store;
                                                   --gateway adds the sign-in service's block (people's sign-in, the pods' coordination)
                                                   --image-namespace writes image.namespace: where your own image pipeline pushes (default: this replica's, with a next step)
                                                   --private-images adds image.pull: the images are private, so the host stores a registry read token
  init fleet --host <id> --repo <owner/name>[@<ref>] [--repo …] (--users <login,login,…> | --org <organisation>)
             [--workspace <owner/name>[@<ref>] …] [--default <owner/name>] [--dir <HQ folder, default .hq>]
                                                   write ${FLEET_FILE}, the fleet file of a host that gives each engineer
                                                   a pod: one entry per --repo (a branch, \`main\` unless @<ref>); each
                                                   --workspace <owner/name> is a clone with no container; --default is the
                                                   pod's first repository (default: the first --repo); both repeat or take
                                                   a comma list; --users or --org says who may hold a pod (one is
                                                   required). Checked against the schema, never overwrites
  init devcontainer [--dir <repo>] [--name <repo name>] [--image <image> | --image-namespace <registry/namespace>]
                    [--port <label>=<number>[:public][:<health path>] …] [--postgres] [--engine <range>]
                                                   write .devcontainer/devcontainer.json: the standard file with the engine's
                                                   block; --port repeats, the first is the default port (default: web=3000:public:/);
                                                   --postgres adds the container's own database; read back through the engine's
                                                   own reader before it is written, never overwrites;
                                                   --image-namespace names where your HQ's images are (\`image\` = <it>/factory-base:<float>)
  repo new <name> [--profile static-site|worker|site-and-worker] [--fleet ${FLEET_FILE}] [--workspace-root <dir>] [--owner <login>] [--ref <sha>] [--release <tag>]
           [--standard <id>] [--standards <dir>] [--write] [--json]
                                                   a new repository with every feature from its first commit, as a folder
                                                   next to the HQ (../<name>) and an entry in the fleet file:
                                                   the standard's layout, the dev-container file, the environments config
                                                   (--profile: a static site, a Worker or both; none: the bare stages), the
                                                   CI and release callers pinned to --ref, its own AGENTS.md pointing back
                                                   at the HQ, and CLAUDE.md importing it. The entry copies the HQ's
                                                   access block and has no allow: it grants nothing. --owner is the GitHub
                                                   owner of the new repository (default: the owner of the HQ's origin
                                                   remote). A dry run unless --write, which refuses a name in the fleet or a
                                                   folder with files and never overwrites; run again with the same flags
                                                   it changes nothing. Runs no git and makes no network call: prints the
                                                   commands for the first commit and the repository on the code host
  standard check [--dir <repo>] [--profile <name>] [--standards <dir>] [--strict] [--json]
                                                   does a repository's tree follow its standard (apps/ and packages/, the
                                                   root files, each unit's contract); the profile and what is deliberately
                                                   different are declared in orchestrator.config.ts (standard: { profile,
                                                   source? }); a standard is found in --standards <dir> (or
                                                   ORCHESTRATOR_STANDARDS_DIR), the config's source, the sets replica.json names,
                                                   then the engine's own; read-only
  standard sync [--dir <repo>] [--profile <name>] [--standards <dir>] [--name <name>] [--ref <sha>] [--release <tag>] [--write] [--json]
                                                   the files the standard starts a repository with (workspace root, base tsconfig,
                                                   .gitignore, README, CLAUDE.md, the CI caller): a dry run, --write creates the
                                                   missing ones and never overwrites
  standard new <app|package> <name> [--dir <repo>] [--profile <name>] [--standards <dir>] [--ref <sha>] [--release <tag>]
                                                   a new unit that already follows the contract (package.json, tsconfig.json, src/);
                                                   --ref is the release commit a set's unit template pins (a dependency on the
                                                   engine repository), a placeholder doctor refuses without it
  standard adopt [--dir <repo>] [--profile <name>] [--standards <dir>] [--json]
                                                   the plan for an existing tree: files to add, folders to move (with the number of
                                                   files that mention each), edits; changes nothing
  doctor [--dir <repo> [--stage <stage>]] [--fleet <${FLEET_FILE}>] [--strict] [--json]
                                                   do a repository's files agree (dev-container file, environments config,
                                                   static contract, workflows: stages, projects, zones, state account, engine
                                                   range, release pins, each replica: target, last published tag, whether its App is
                                                   stored, by name, when --stage is given), and across the fleet which state accounts are shared
  doctor [${FLEET_FILE}] [--host <id>] [--strict] [--json]      the SKEW report: engine sha, the caller's pins, base image, gateway tag, host, and this device's key exchange with the pod (offline)

  <id> names hosts/<id>.yml in the HQ folder (or a path to a .yml). The HQ folder is the .hq/ of the repository FACTORY_ROOT names when set, else the
  .hq/ folder found from the folder you run in (up to the top of the git work tree), else .hq/ of the repository you
  are in, where a new HQ is made.
`;

export interface Io {
  out: (s: string) => void;
  err: (s: string) => void;
  env: NodeJS.ProcessEnv;
  /** stdin as text, for `secrets set` (the value is never an argument). */
  readStdin?: () => Promise<string>;
  /** The host engine's external seams; tests inject fakes, the CLI binds the real ones. */
  engineDeps?: HostEngineDeps;
  /** The container engine's seams (a superset of the host engine's). */
  containerDeps?: ContainerDeps;
  /** This device's Tailscale client, which `doctor` reads a pod's connection from (tests inject a fake; the CLI binds the real one). */
  tailscale?: TailscaleCli;
  /** `setup github-app`'s browser hand-off: resolves with GitHub's one-time code (tests; the CLI binds the local listener). */
  githubAppHandoff?: (o: HandoffOptions) => Promise<string>;
  /** The `infra` verbs' process runner (tests; the CLI binds the real one). */
  infraRun?: SstRunner;
  /** The HTTP client of the `infra` verbs that ask Cloudflare (`token-check`, `previews`; tests inject a fake). */
  fetch?: typeof fetch;
  /** The clock `infra previews` takes ages from (tests). */
  now?: () => Date;
}

function flagString(
  flags: ParsedArgs["flags"],
  name: string,
): string | undefined {
  const v = flags[name];
  return typeof v === "string" ? v : undefined;
}

/** Runs one invocation; returns the exit code. Exported so tests drive it without a subprocess. */
export async function run(argv: string[], io: Io): Promise<number> {
  const { positional, flags } = parseArgs(argv);
  const verb = positional[0];
  if (!verb || verb === "help" || flags.help) {
    io.out(USAGE);
    // Asked for help (`help`, `--help`): 0. Given nothing at all: 2, the
    // "you forgot the verb" exit, so a caller workflow that lost its argv
    // fails rather than prints usage and moves on.
    return verb || flags.help ? 0 : 2;
  }

  if (verb === "validate" && flags.against !== undefined) {
    const against = flagValues(argv, "against");
    if (against.length === 0 || flags.against === true) {
      io.err(
        `error: --against needs a fleet file: validate [${FLEET_FILE}] --against <other ${FLEET_FILE}> [--against <another>] [--json]`,
      );
      return 2;
    }
    const conflicting = ["siblings", "offline", "host"].filter(
      (f) => flags[f] !== undefined,
    );
    if (conflicting.length) {
      io.err(
        `error: --against compares fleet files with each other and reads no repository from GitHub: --${conflicting.join(", --")} do not go with it`,
      );
      return 2;
    }
    const files = [
      resolveFleetFile(positional[1]),
      ...against.map((f) => resolveFleetFile(f)),
    ];
    const distinct = new Set(files.map((f) => path.resolve(f)));
    if (distinct.size !== files.length) {
      io.err(
        "error: --against names one fleet file twice: a file compared with itself clashes with everything it says",
      );
      return 2;
    }
    const facts: FleetFacts[] = [];
    const notes: string[] = [];
    for (const file of files) {
      try {
        const read = await readFleetFacts(file, {
          resolvers: {
            env: io.env,
            fetchText: fetchTextVia(containerDeps(io).fetch),
          },
        });
        facts.push(read.facts);
        notes.push(...read.notes);
      } catch (e) {
        io.err(`error: ${(e as Error).message}`);
        return 1;
      }
    }
    const collisions = findCollisions(facts);
    if (flags.json) {
      io.out(
        JSON.stringify(
          { ok: collisions.length === 0, files, collisions, notes },
          null,
          2,
        ),
      );
    } else {
      for (const n of notes) io.err(`note: ${n}`);
      for (const c of collisions) io.err(`error: ${describeCollision(c)}`);
      if (collisions.length === 0)
        io.out(
          `${files.join(", ")}: no collisions between ${files.length} fleet files`,
        );
    }
    return collisions.length === 0 ? 0 : 1;
  }

  if (verb === "validate") {
    const manifest = resolveFleetFile(positional[1]);
    if (flags.siblings !== undefined && flags.siblings !== true) {
      io.err(
        `error: --siblings takes no value: validate [${FLEET_FILE}] --siblings (the file comes first)`,
      );
      return 2;
    }
    const siblings = flags.siblings === true;
    if (siblings && flags.offline === true) {
      io.err(
        "error: --siblings reads each repository from its checkout next to the fleet file and --offline reads none: use one of them",
      );
      return 2;
    }
    const host = hostOption(io, flagString(flags, "host"));
    if (host === null) return 1;
    const workspaceRoot = flagString(flags, "workspace-root");
    const report = await validateFile(manifest, {
      ...host,
      offline: flags.offline === true,
      siblings,
      ...(workspaceRoot !== undefined ? { workspaceRoot } : {}),
      // The same one fetch seam `plan` reads through (a fake in tests).
      resolvers: {
        env: io.env,
        fetchText: fetchTextVia(containerDeps(io).fetch),
      },
    });
    if (flags.json) {
      // `stack` is what the reusable workflow logs into and
      // reads back after the verb: the NON-SECRET half of the state backend
      // (name + URL), computed without consulting any credential — the
      // backend's `env()` is what needs those, and it is not called here.
      // The same keys for both file kinds, so the workflow's reader needs
      // no second shape; a fleet adds `repos` (ref → sha per entry).
      const state = report.host ? stateBackend(report.host, io.env) : undefined;
      io.out(
        JSON.stringify(
          {
            kind: report.kind,
            pod: report.kind === "fleet" && Boolean(report.fleet?.pod),
            ok: report.ok,
            errors: report.errors,
            warnings: report.warnings,
            notes: report.notes ?? [],
            host: report.host?.id ?? null,
            zone: report.kind === "fleet" ? null : (report.zone ?? null),
            stack: state
              ? {
                  provider: state.kind,
                  name: state.stackName,
                  backendUrl: state.backendUrl,
                }
              : null,
            ...(report.kind === "fleet"
              ? {
                  repos: report.repos ?? [],
                  skipped: report.skipped ?? [],
                  ...(report.discovery ? { discovery: report.discovery } : {}),
                }
              : {}),
          },
          null,
          2,
        ),
      );
    } else {
      for (const w of report.warnings) io.err(`warning: ${w}`);
      for (const n of report.notes ?? []) io.err(`note: ${n}`);
      for (const e of report.errors) io.err(`error: ${e}`);
      if (report.ok && report.kind === "fleet") {
        const lines = (report.repos ?? []).map(
          (r) =>
            `  ${r.slug}@${r.ref}${r.sha && r.sha !== r.ref ? ` → ${r.sha}` : ""} (${r.kind === "workspace" ? "workspace" : r.devcontainerPath}${r.sshPort !== null ? `, ssh :${r.sshPort}` : ""}${r.sha ? "" : ", not fetched"}${r.source === "discovered" ? ", discovered" : ""})`,
        );
        for (const s of report.skipped ?? [])
          lines.push(`  ${s} (enabled: false, skipped)`);
        for (const d of report.discovery ?? []) {
          lines.push(`  ${renderDiscoveryLine(d)}`);
          for (const f of d.found)
            if (f.skipped === "pending")
              lines.push(`    ${f.slug}@${f.ref} (pending: not joined)`);
        }
        io.out(
          `${manifest}: fleet OK${report.host ? ` (host ${report.host.id} from ${report.hostSource})` : ""}, ${(report.repos ?? []).length} repo(s)${siblings ? " read from the checkouts next to it" : ""}${lines.length ? `:\n${lines.join("\n")}` : ""}`,
        );
      } else if (report.ok && report.kind !== "fleet") {
        io.out(
          `${manifest}: ${report.kind === "devcontainer" ? "dev-container OK" : "OK"}${report.host ? ` (host ${report.host.id} from ${report.hostSource}, zone ${report.zone})` : ""}`,
        );
      }
    }
    return report.ok ? 0 : 1;
  }

  if (verb === "plan" && positional[1] === "host") {
    const id = positional[2] ?? flagString(flags, "host");
    if (!id) {
      io.err("error: plan host needs <id>");
      return 2;
    }
    const deps = engineDeps(io);
    const spec = loadHostSpec(id, deps.root);
    // `--pods <n>`: what n pods of this fleet's shape need against the host
    // (a sum of memory ceilings; nothing is planned or applied).
    const podsFlag = flagString(flags, "pods");
    if (podsFlag !== undefined) {
      const n = Number(podsFlag);
      if (!Number.isInteger(n) || n < 1) {
        io.err("error: --pods needs a whole number of at least 1");
        return 2;
      }
      const fleetPath = path.resolve(
        resolveFleetFile(flagString(flags, "fleet")),
      );
      if (!fs.existsSync(fleetPath)) {
        io.err(
          `error: --pods reads the fleet's pod shape and ${fleetPath} does not exist — pass --fleet <${FLEET_FILE}>`,
        );
        return 2;
      }
      const parsed = parseFleetText(
        fs.readFileSync(fleetPath, "utf8"),
        fleetPath,
      );
      if (!parsed.fleet) {
        for (const e of parsed.errors) io.err(`error: ${e}`);
        return 1;
      }
      const members = parsed.fleet.repos.filter(
        (r) => r.enabled !== false && !isWorkspaceEntry(r),
      ).length;
      for (const line of sizePods(
        spec,
        {
          members,
          memberMemory: parsed.fleet.pod?.limits?.memory,
          fixedMib: podFixedMemoryMib([], true),
        },
        n,
      ))
        io.out(line);
      return 0;
    }
    const steps = await hostPlan(spec, deps);
    io.out(
      flags.json
        ? JSON.stringify(steps, null, 2)
        : `${steps.length} planned step(s) for host ${spec.id}; DNS gate passed`,
    );
    return 0;
  }

  if (verb === "plan") {
    const manifest = resolveFleetFile(positional[1]);
    const user = flagString(flags, "user") ?? io.env.GITHUB_ACTOR;
    if (!user) {
      io.err("error: plan needs --user <login> (or GITHUB_ACTOR)");
      return 2;
    }
    const host = hostOption(io, flagString(flags, "host"));
    if (host === null) return 1;
    // A fleet without a `pod:` block is refused by KIND before anything is
    // read (no GitHub call for a file this verb cannot plan): it lists
    // repos, and `plan` renders ONE developer's container or pod.
    if (podlessFleet(manifest)) {
      io.err(`error: ${podlessFleetError(manifest)}`);
      return 1;
    }
    // One reader for every file kind (validate's): a standard
    // devcontainer.json renders the developer's container; a POD fleet
    // reads every enabled member's file through the engine's
    // one fetch seam (a fake in tests, `FACTORY_GITHUB_TOKEN` for a private
    // repo) and renders the pod. `--offline` never fetches: the outline the
    // fleet file alone decides, with a note naming what is missing.
    const report = await validateFile(manifest, {
      ...host,
      offline: flags.offline === true,
      resolvers: {
        env: io.env,
        fetchText: fetchTextVia(containerDeps(io).fetch),
      },
    });
    for (const w of report.warnings) io.err(`warning: ${w}`);
    for (const e of report.errors) io.err(`error: ${e}`);
    if (!report.ok || !report.host) return 1;
    if (report.kind === "fleet") {
      if (!report.fleet?.pod) {
        io.err(`error: ${podlessFleetError(manifest)}`);
        return 1;
      }
      const entry = flagString(flags, "entry");
      if (!report.read) {
        const outline = podOutline(
          report.fleet.pod,
          report.repos ?? [],
          user,
          report.host,
          { entry, skipped: report.skipped },
        );
        io.out(
          flags.json
            ? JSON.stringify(outline, null, 2)
            : renderPodOutlineText(outline, report.host.id),
        );
        return 0;
      }
      const pod = planPod(report.read, user, report.host, { entry });
      const discovery = report.discovery ?? [];
      io.out(
        flags.json
          ? JSON.stringify(
              discovery.length ? { ...pod, discovery } : pod,
              null,
              2,
            )
          : discovery.length
            ? [
                renderPlanText(pod, report.host.id).replace(/\n+$/, ""),
                ...discovery.map((d) => renderDiscoveryLine(d)),
              ].join("\n")
            : renderPlanText(pod, report.host.id),
      );
      return 0;
    }
    if (!report.manifest) return 1;
    const plan = planContainer(report.manifest, report.host, user, report.zone);
    io.out(
      flags.json
        ? JSON.stringify(plan, null, 2)
        : renderPlanText(plan, report.host.id),
    );
    return 0;
  }

  if (verb === "replicator") {
    // The words after the verb go to the program unchanged (its flags are its own, and `--allow-value` repeats).
    const at = argv.indexOf("replicator");
    return replicatorVerb(argv.slice(at + 1), {
      out: io.out,
      err: io.err,
      env: io.env,
    });
  }

  const key =
    positional.length >= 2 &&
    (verb === "host" ||
      verb === "container" ||
      verb === "fleet" ||
      verb === "repo" ||
      verb === "resources" ||
      verb === "secrets" ||
      verb === "infra" ||
      verb === "standard" ||
      verb === "ci" ||
      verb === "tailnet")
      ? `${verb} ${positional[1]}`
      : verb;

  if (key === "setup" && positional[1] === "github-app") {
    const id = flagString(flags, "host");
    if (!id) {
      io.err(
        "error: setup github-app needs --host <id> [--org <organisation>] [--name <app name>] [--print | --code <code>] [--port <n>] [--github-url <https://…>]",
      );
      return 2;
    }
    const deps = engineDeps(io);
    const spec = loadHostSpec(id, deps.root);
    if (flags.check === true) {
      // Is the App installed on every repository the fleet lists? Reads the stored App; changes nothing.
      const fleetPath = path.resolve(
        deps.root,
        resolveFleetFile(flagString(flags, "fleet")),
      );
      if (!fs.existsSync(fleetPath)) {
        io.err(
          `error: setup github-app --check reads the fleet's repositories and ${fleetPath} does not exist — pass --fleet <${FLEET_FILE}>`,
        );
        return 2;
      }
      const parsed = parseFleetText(
        fs.readFileSync(fleetPath, "utf8"),
        fleetPath,
      );
      if (!parsed.fleet) {
        for (const e of parsed.errors) io.err(`error: ${e}`);
        return 1;
      }
      const slugs = parsed.fleet.repos
        .filter((r) => r.enabled)
        .map((r) => normaliseRepoUrl(r.url)?.slug)
        .filter((x): x is string => typeof x === "string");
      const names = appSecretNames(spec);
      const provider = secretsProvider(spec, deps, await openState(spec, deps));
      const report = await checkInstallations(
        spec,
        await provider.resolve([names.appId, names.privateKey]),
        slugs,
        deps.fetch,
        undefined,
        githubApiBase(
          (flagString(flags, "github-url") ?? GITHUB_WEB).replace(/\/+$/, ""),
        ),
      );
      io.out(`${renderInstallations(report)}\n`);
      return report.missing.length ? 1 : 0;
    }
    const webBase = (flagString(flags, "github-url") ?? GITHUB_WEB).replace(
      /\/+$/,
      "",
    );
    const owner = { org: flagString(flags, "org") };
    const name = flagString(flags, "name");
    if (flags.print === true) {
      // What would be asked for, and of whom: nothing is created or stored.
      const manifest = buildManifest(spec, {
        name,
        redirectUrl: "http://127.0.0.1:<port>/callback",
      });
      io.out(
        JSON.stringify(
          {
            postsTo: newAppUrl(webBase, owner, "STATE").replace(
              /STATE$/,
              "<state>",
            ),
            manifest,
            stores: Object.values(appSecretNames(spec)),
          },
          null,
          2,
        ),
      );
      return 0;
    }
    // The key is the App's only copy: a state a GitHub-hosted runner throws away would lose it with the run.
    assertStateOutlivesRun(spec, io.env);
    if (flags.link === true) {
      // From a phone, or any machine with no browser: one link to the project's App page, which returns
      // the one-time code sealed to the host's inbox. `--sealed` is the second half.
      const out = await signInAppLink(
        spec,
        {
          page: flagString(flags, "page") ?? APP_PAGE_DEFAULT,
          org: owner.org,
          name,
          webBase,
        },
        deps,
      );
      if (out.kind === "stored") {
        io.out(
          `app stored: host ${id} already holds its App (${out.names.join(", ")}). \`setup github-app --host ${id} --check\` says where it is installed.`,
        );
        return 0;
      }
      io.out(`inbox public key: ${out.publicKey}`);
      io.out(`app setup link: ${out.link}`);
      io.out(
        "Next: open the link, approve the App on GitHub, copy the sealed code the page shows, then run this verb again with `--sealed` and that text on stdin. The link works once.",
      );
      return 0;
    }
    if (flags.sealed === true) {
      const stored = await signInAppAccept(
        spec,
        await (io.readStdin ?? defaultReadStdin)(),
        deps,
        webBase,
      );
      io.out(`stored ${stored.stored.join(", ")}`);
      io.out(`app install link: ${stored.installUrl}`);
      io.out(renderStored(spec, stored));
      return 0;
    }
    // The store is opened BEFORE the code is spent: GitHub's code is single-use and its answer holds the
    // only copy of the key, so a store that cannot be reached must stop the run while nothing is lost.
    const provider = secretsProvider(spec, deps, await openState(spec, deps));
    if (!provider.set)
      throw new Error(
        `${provider.describe()} has no write path the engine owns — store the four values yourself`,
      );
    await provider.list();
    const port = flagString(flags, "port");
    const code =
      flagString(flags, "code") ??
      (await (io.githubAppHandoff ?? waitForManifestCode)({
        spec,
        owner,
        name,
        webBase,
        ...(port ? { port: Number(port) } : {}),
        onReady: (url) =>
          io.err(
            `Open this link in a browser on this machine and approve the App: ${url}\n(waiting; nothing is stored until GitHub answers)`,
          ),
      }));
    const app = await exchangeManifestCode(
      code,
      deps.fetch,
      githubApiBase(webBase),
    );
    const stored = await storeApp(spec, provider, app, webBase);
    io.out(renderStored(spec, stored));
    return 0;
  }

  if (key === "bootstrap") {
    const id = flagString(flags, "host");
    if (!id) {
      io.err(
        "error: bootstrap needs --host <id> [--approve <digest>] [--json] (and the init host / init fleet flags when the files are not written yet)",
      );
      return 2;
    }
    const deps = engineDeps(io);
    const hostFlags = flagString(flags, "profile")
      ? await withAccountFromToken(hostInitOptions(flags), io, deps.fetch)
      : hostInitOptions(flags);
    const fleetFlags = fleetInitOptions(flags, argv, id);
    const summary = (r: {
      ok: boolean;
      written: string[];
      errors: string[];
    }) => ({
      ok: r.ok,
      written: r.written,
      errors: r.errors,
    });
    try {
      const report = await runBootstrap({
        root: deps.root,
        host: id,
        ...(flagString(flags, "profile")
          ? {
              initHost: () =>
                summary(initHost({ ...hostFlags, id, dir: deps.root })),
            }
          : {}),
        ...(listFlag(argv, "repo").length > 0 || fleetFlags.workspaces?.length
          ? {
              initFleet: () =>
                summary(initFleet({ ...fleetFlags, dir: deps.root })),
            }
          : {}),
        approve: flagString(flags, "approve"),
        validate: async () => {
          const errors: string[] = [];
          let spec: HostSpec | undefined;
          try {
            spec = loadHostSpec(id, deps.root);
          } catch (e) {
            errors.push((e as Error).message.split("\n")[0]!);
          }
          const fleet = await validateFile(fleetFileIn(deps.root), {
            ...(spec
              ? {
                  hostSpec: {
                    spec,
                    source: hostSpecPath(id, deps.root),
                  },
                }
              : {}),
            offline: true,
          });
          if (!fleet.ok) errors.push(...fleet.errors);
          return errors;
        },
        grants: () => setupPlan(loadHostSpec(id, deps.root), deps),
        preview: async () =>
          JSON.stringify(await hostPlan(loadHostSpec(id, deps.root), deps)),
        isUp: async () => {
          try {
            const spec = loadHostSpec(id, deps.root);
            const exported = await infraForHost(
              spec,
              await openState(spec, deps),
            ).exportState();
            return Object.keys(rootOutputs(exported)).length > 0;
          } catch {
            return undefined;
          }
        },
      });
      io.out(
        flags.json ? JSON.stringify(report, null, 2) : renderBootstrap(report),
      );
      return report.ok ? 0 : 1;
    } catch (e) {
      if (e instanceof BootstrapError) {
        io.err(`error: ${e.message}`);
        return 1;
      }
      throw e;
    }
  }

  if (key === "setup" && positional[1] === "plan") {
    const id = flagString(flags, "host");
    if (!id) {
      io.err("error: setup plan needs --host <id> [--json]");
      return 2;
    }
    const deps = engineDeps(io);
    const report = await setupPlan(loadHostSpec(id, deps.root), deps);
    io.out(
      flags.json ? JSON.stringify(report, null, 2) : renderSetupPlan(report),
    );
    return report.ok ? 0 : 1;
  }

  if (
    key === "setup" &&
    positional[1] === "tailnet-policy" &&
    flags.against !== undefined
  ) {
    const against = flagValues(argv, "against");
    if (against.length === 0 || flags.against === true || flags.host) {
      io.err(
        `error: setup tailnet-policy --against needs the other teams' fleet files and no --host: setup tailnet-policy [${FLEET_FILE}] --against <other ${FLEET_FILE}> [--against <another>] [--ports <a-b>] [--check]`,
      );
      return 2;
    }
    const files = [
      resolveFleetFile(positional[2]),
      ...against.map((f) => resolveFleetFile(f)),
    ];
    if (new Set(files.map((f) => path.resolve(f))).size !== files.length) {
      io.err(
        "error: --against names one fleet file twice: one team is one fleet",
      );
      return 2;
    }
    const deps = engineDeps(io);
    try {
      const { out, code } = await tailnetPolicyForTeams({
        files,
        ports: flagString(flags, "ports"),
        check: flags.check === true,
        readTeam: async (file) =>
          (
            await readFleetFacts(file, {
              resolvers: {
                env: io.env,
                fetchText: fetchTextVia(containerDeps(io).fetch),
              },
            })
          ).facts.hosts.map((h) => h.spec),
        readPolicy: (spec) => tailnetPolicyOf(spec, deps),
      });
      io.out(out);
      return code;
    } catch (e) {
      io.err(`error: ${(e as Error).message}`);
      return 1;
    }
  }

  if (key === "setup" && positional[1] === "tailnet-policy") {
    const id = flagString(flags, "host");
    if (!id) {
      io.err(
        "error: setup tailnet-policy needs --host <id> [--ports <a-b>] [--check]",
      );
      return 2;
    }
    const deps = engineDeps(io);
    const spec = loadHostSpec(id, deps.root);
    try {
      if (flags.check === true) {
        const findings = checkTailnetPolicy(
          await tailnetPolicyOf(spec, deps),
          spec,
        );
        io.out(renderPolicyCheck(findings, spec));
        return findings.length ? 1 : 0;
      }
      io.out(renderTailnetPolicy(spec, flagString(flags, "ports")));
      return 0;
    } catch (e) {
      io.err(`error: ${(e as Error).message}`);
      return 1;
    }
  }

  if (key === "setup" && positional[1] === "app") {
    const sub = positional[2];
    const id = flagString(flags, "host");
    const purposeFlag = flagString(flags, "purpose");
    const repository = flagString(flags, "repository");
    if ((sub !== "link" && sub !== "accept") || !id || !repository) {
      io.err(
        "error: setup app needs `link` or `accept` (sealed code on stdin), --host <id>, --purpose <" +
          APP_PURPOSE_NAMES.join("|") +
          "> and --repository <owner/name> [--org <organisation>] [--name <app name>] [--page <https url>]",
      );
      return 2;
    }
    // `distribution` is the replicator's earlier name, accepted for one release.
    const purpose = purposeFlag ? resolveAppPurpose(purposeFlag) : undefined;
    if (!purpose) {
      io.err(
        `error: --purpose is one of ${APP_PURPOSE_NAMES.join(", ")} (got \`${purposeFlag ?? ""}\`)`,
      );
      return 2;
    }
    const permissionsLine = `app permissions: ${describePermissions(purposePermissions(purpose))} (on ${repository} only; docs/github-apps.md)`;
    const deps = engineDeps(io);
    const spec = loadHostSpec(id, deps.root);
    const opts = {
      purpose,
      repository,
      page: flagString(flags, "page") ?? APP_PAGE_DEFAULT,
      org: flagString(flags, "org"),
      name: flagString(flags, "name"),
    };
    if (sub === "link") {
      const out = await setupAppLink(spec, opts, deps);
      if (out.kind === "verified") {
        io.out(`app verified: ${purpose} App ${out.slug} reads ${repository}`);
        io.out(permissionsLine);
        if (out.note) io.out(`note: ${out.note}`);
        return 0;
      }
      if (out.kind === "install") {
        io.out(`app install needed: ${out.message}`);
        io.out(permissionsLine);
        io.out(`app install link: ${out.installUrl}`);
        return 1;
      }
      if (out.kind === "failed") {
        io.out(`app not verified: ${out.message}`);
        return 1;
      }
      if (out.note) io.out(`note: ${out.note}`);
      io.out(permissionsLine);
      io.out(`app setup link: ${out.link}`);
      io.out(
        `Next: open the link, approve the App, install it on ${repository}, then hand the sealed code the page shows to \`setup app accept\` (the key it was sealed to works once).`,
      );
      return 0;
    }
    const done = await setupAppAccept(
      spec,
      opts,
      await (io.readStdin ?? defaultReadStdin)(),
      deps,
    );
    io.out(`stored ${done.stored.join(", ")}`);
    if (done.verify.ok) {
      io.out(
        `app verified: ${purpose} App ${done.verify.slug} reads ${repository}`,
      );
      io.out(permissionsLine);
      return 0;
    }
    io.out(`app not verified: ${done.verify.message}`);
    io.out(permissionsLine);
    if (done.verify.installUrl)
      io.out(`app install link: ${done.verify.installUrl}`);
    return 1;
  }

  if (key === "setup") {
    io.err(
      "error: setup takes one of: `orchestrator setup github-app --host <id> [--org <organisation>]`, `orchestrator setup app link|accept --host <id> --purpose <purpose> --repository <owner/name>`, `orchestrator setup plan --host <id> [--json]` or `orchestrator setup tailnet-policy --host <id> [--ports <a-b>] [--check]` (several teams: `orchestrator setup tailnet-policy <fleet file> --against <other fleet file>`)",
    );
    return 2;
  }

  if (key === "ci audit") {
    return ciAuditVerb(
      {
        flagNames: Object.keys(flags),
        workflows: listFlag(argv, "workflow"),
        runs: flagString(flags, "runs"),
        repo: flagString(flags, "repo"),
        branch: flagString(flags, "branch"),
        event: flagString(flags, "event"),
        fixture: flagString(flags, "fixture"),
        json: flags.json === true,
      },
      {
        out: io.out,
        err: io.err,
        env: io.env,
        ...(io.fetch ? { fetch: io.fetch } : {}),
      },
    );
  }

  if (key === "ci") {
    io.err(
      "error: ci takes one verb: `orchestrator ci audit` (see `orchestrator help`)",
    );
    return 2;
  }

  if (
    key === "standard check" ||
    key === "standard sync" ||
    key === "standard new" ||
    key === "standard adopt"
  ) {
    const dir = flagString(flags, "dir") ?? ".";
    const profile = flagString(flags, "profile");
    const standards =
      flagString(flags, "standards") ?? io.env.ORCHESTRATOR_STANDARDS_DIR;
    try {
      if (key === "standard check") {
        const report = applyStandardStrict(
          await standardRun({ dir, profile, standards }),
          flags.strict === true,
        );
        io.out(
          flags.json ? JSON.stringify(report, null, 2) : renderStandard(report),
        );
        return report.ok ? 0 : 1;
      }
      const ctx = await standardContext({ dir, profile, standards });
      if (key === "standard sync") {
        const write = flags.write === true;
        const result = standardSync({
          dir: ctx.dir,
          standard: ctx.standard,
          name: flagString(flags, "name"),
          ref: flagString(flags, "ref"),
          release: flagString(flags, "release"),
          values: ctx.decl?.values,
          own: ctx.decl?.own,
          replicas: ctx.replicas,
          write,
        });
        io.out(
          flags.json
            ? JSON.stringify(result, null, 2)
            : renderSync(result, write),
        );
        return 0;
      }
      if (key === "standard new") {
        const kind = positional[2];
        const name = positional[3];
        if (!kind || !name) {
          io.err(
            `error: standard new needs a kind and a name: \`orchestrator standard new ${ctx.standard.units.map((u) => u.kind).join("|")} <name> [--dir <repo>]\``,
          );
          return 2;
        }
        const written = standardNewUnit({
          dir: ctx.dir,
          standard: ctx.standard,
          kind,
          name,
          ref: flagString(flags, "ref"),
          release: flagString(flags, "release"),
        });
        io.out(
          [
            `wrote ${written.length} file(s):`,
            ...written.map((f) => `  ${f}`),
            `next: run \`pnpm install\` so the workspace links it, then \`orchestrator standard check\``,
          ].join("\n"),
        );
        return 0;
      }
      const plan = standardAdopt({
        dir: ctx.dir,
        standard: ctx.standard,
        ...(ctx.decl?.exempt ? { exempt: ctx.decl.exempt } : {}),
      });
      io.out(flags.json ? JSON.stringify(plan, null, 2) : renderAdopt(plan));
      return 0;
    } catch (e) {
      io.err(`error: ${(e as Error).message}`);
      return 2;
    }
  }

  if (key === "standard") {
    io.err(
      "error: standard takes one verb: `orchestrator standard check|sync|new|adopt` (see `orchestrator help`)",
    );
    return 2;
  }

  if (key === "repo new") {
    const str = (n: string) => flagString(flags, n);
    const name = positional[2];
    const stray = positional.slice(3);
    const known = new Set([
      "profile",
      "fleet",
      "owner",
      "ref",
      "release",
      "standard",
      "standards",
      "workspace-root",
      "write",
      "json",
    ]);
    const bad =
      name === undefined
        ? "repo new needs the repository's name: repo new <name> [--profile …] [--write]"
        : stray.length
          ? `unexpected ${stray.map((a) => `\`${a}\``).join(" ")}: repo new takes one name`
          : Object.keys(flags).find((f) => !known.has(f)) !== undefined
            ? `repo new takes no --${Object.keys(flags).find((f) => !known.has(f))}`
            : ([
                "profile",
                "fleet",
                "owner",
                "ref",
                "release",
                "standard",
                "standards",
                "workspace-root",
              ]
                .filter(
                  (f) => flags[f] !== undefined && typeof flags[f] !== "string",
                )
                .map((f) => `--${f} needs a value`)[0] ??
              (flags.write !== undefined && flags.write !== true
                ? "--write takes no value"
                : undefined));
    if (bad !== undefined) {
      io.err(`error: ${bad}`);
      return 2;
    }
    const standards = str("standards") ?? io.env.ORCHESTRATOR_STANDARDS_DIR;
    const r = repoNew({
      name: name!,
      profile: str("profile"),
      fleet: str("fleet"),
      owner: str("owner"),
      ref: str("ref"),
      release: str("release"),
      standard: str("standard"),
      standards: standards ? [standards] : [],
      write: flags.write === true,
      workspaceRoot: str("workspace-root"),
      env: io.env,
    });
    if (flags.json === true) io.out(JSON.stringify(r, null, 2));
    else (r.ok ? io.out : io.err)(renderRepoNew(r));
    return r.status === "usage" ? 2 : r.ok ? 0 : 1;
  }

  if (key === "init" && positional[1] === "fleet") {
    const r = initFleet(fleetInitOptions(flags, argv));
    (r.ok ? io.out : io.err)(renderInitFleet(r));
    return r.ok ? 0 : 1;
  }

  if (key === "init" && positional[1] === "devcontainer") {
    const str = (n: string) => flagString(flags, n);
    const r = initDevcontainer({
      dir: str("dir") ?? ".",
      name: str("name"),
      image: str("image"),
      imageNamespace: str("image-namespace"),
      ports: flagValues(argv, "port"),
      postgres: flags.postgres === true,
      engine: str("engine"),
    });
    (r.ok ? io.out : io.err)(renderInitDevcontainer(r));
    return r.ok ? 0 : 1;
  }

  if (key === "init" && positional[1] === "host") {
    const r = initHost(
      await withAccountFromToken(
        hostInitOptions(flags),
        io,
        engineDeps(io).fetch,
      ),
    );
    (r.ok ? io.out : io.err)(renderInitHost(r));
    return r.ok ? 0 : 1;
  }

  if (key === "init") {
    const str = (n: string) => flagString(flags, n);
    // `--profile` names a kind of repository (static-site, worker, …) or a standard: the
    // engine's own (`repo`), the sets `replica.json` names, or a folder given as --standards.
    const standards = str("standards") ?? io.env.ORCHESTRATOR_STANDARDS_DIR;
    const dirs = standardSearchDirs(standards ? [standards] : []);
    const profile = str("profile");
    const isStandard =
      profile !== undefined &&
      !(PROFILES as readonly string[]).includes(profile) &&
      listStandards(dirs).includes(profile);
    const init = (o: Parameters<typeof initRepo>[0]) =>
      isStandard ? initStandard(o, profile, dirs) : initRepo(o);
    const r = init({
      dir: str("dir") ?? ".",
      name: str("name"),
      zone: str("zone"),
      static: flags.static === true,
      profile: str("profile"),
      account: str("account"),
      ref: str("ref"),
      release: str("release"),
    });
    (r.ok ? io.out : io.err)(renderInit(r));
    return r.ok ? 0 : 1;
  }

  if (
    key === "doctor" &&
    (flags.dir !== undefined || flags.fleet !== undefined)
  ) {
    const dir = flagString(flags, "dir");
    const fleetFile = flagString(flags, "fleet");
    if (
      (flags.dir !== undefined && !dir) ||
      (flags.fleet !== undefined && !fleetFile)
    ) {
      io.err(
        `error: doctor --dir <repo> and --fleet <${FLEET_FILE}> each take a path`,
      );
      return 2;
    }
    const reports: DoctorReport[] = [];
    // `--stage <stage>` lets the replicas report read the stage's stored NAMES (never a value).
    const doctorStage = flagString(flags, "stage");
    if (dir)
      reports.push(
        await repoDoctor({
          dir,
          env: io.env,
          ...(doctorStage
            ? {
                storedNames: async () =>
                  heldSecretNames(
                    await openRepoInfra({
                      config: path.resolve(dir, CONFIG_FILE),
                      stage: doctorStage,
                      env: io.env,
                      log: () => {},
                      ...(io.infraRun ? { run: io.infraRun } : {}),
                    }),
                  ),
              }
            : {}),
        }),
      );
    if (fleetFile)
      reports.push(
        await fleetDoctor({
          file: fleetFile,
          env: io.env,
          fetchText: fetchTextVia(containerDeps(io).fetch),
        }),
      );
    const merged = applyStrict(
      {
        findings: reports.flatMap((r) => r.findings),
        ok: reports.every((r) => r.ok),
      },
      flags.strict === true,
    );
    io.out(
      flags.json
        ? JSON.stringify(merged, null, 2)
        : renderDoctor(merged).replace(/\n$/, ""),
    );
    return merged.ok ? 0 : 1;
  }

  if (key === "doctor") {
    const deps = engineDeps(io);
    const h = hostOption(io, flagString(flags, "host"));
    if (h === null) return 1;
    const report = applyStrict(
      await doctor({
        file: resolveFleetFile(positional[1]),
        root: deps.engineRoot ?? deps.root,
        // This device's own Tailscale client: the connection to the pod's device is read from it.
        tailscale: io.tailscale ?? defaultTailscaleCli(io.env),
        ...h,
      }),
      flags.strict === true,
    );
    io.out(
      flags.json
        ? JSON.stringify(report, null, 2)
        : renderDoctor(report).replace(/\n$/, ""),
    );
    return report.ok ? 0 : 1;
  }

  // The HQ's verbs (`fleet list|clone|exec|run`): the fleet file
  // and the checkouts next to it, no host and no network (fleet/verbs.ts).
  if (verb === "fleet" && isHqVerb(positional[1])) {
    const rest = [...argv];
    for (const word of ["fleet", positional[1]]) {
      const at = rest.indexOf(word);
      if (at !== -1) rest.splice(at, 1);
    }
    return fleetHqVerb(positional[1], { argv: rest, flags }, io);
  }

  if (key === "fleet status") {
    const h = hostOption(io, flagString(flags, "host"));
    if (h === null) return 1;
    const offline = flags.offline === true;
    let status: FleetStatus;
    try {
      status = await fleetStatus(
        {
          fleetPath: resolveFleetFile(
            flagString(flags, "fleet") ?? positional[2],
          ),
          ...(h.hostSpec ? { hostSpec: h.hostSpec } : {}),
          offline,
          records: flags["no-records"] !== true,
        },
        offline ? undefined : containerDeps(io),
      );
    } catch (e) {
      io.err(`error: ${(e as Error).message}`);
      return 1;
    }
    const driftDir = flagString(flags, "drift-dir");
    if (driftDir) {
      try {
        status = applyDrift(status, readDriftDir(path.resolve(driftDir)));
      } catch (e) {
        io.err(`error: --drift-dir ${driftDir}: ${(e as Error).message}`);
        return 1;
      }
    }
    io.out(
      flags.json ? JSON.stringify(status, null, 2) : renderFleetStatus(status),
    );
    return 0;
  }

  if (key === "fleet bump") {
    const to = flagString(flags, "to");
    if (!to) {
      io.err("error: fleet bump needs --to <release> (a tag such as v1.26.0)");
      return 2;
    }
    const checkout = flagString(flags, "dir");
    if (checkout !== undefined) {
      if (
        flags["open-prs"] === true ||
        flagString(flags, "repos") !== undefined
      ) {
        io.err(
          "error: --dir bumps one checkout in place; --open-prs and --repos are the fleet form's",
        );
        return 2;
      }
      const sha = flagString(flags, "sha");
      const token = io.env.FACTORY_GITHUB_TOKEN ?? io.env.GITHUB_TOKEN;
      try {
        const plan = await planLocalBump({
          dir: checkout,
          to,
          sha,
          tagCommit: (repo, tag) =>
            restGithub(containerDeps(io).fetch, token).tagCommit(repo, tag),
          widenRange: flags["widen-range"] === true,
        });
        const written =
          flags.write === true ? applyLocalBump(plan, checkout) : undefined;
        io.out(
          flags.json
            ? JSON.stringify({ ...plan, written: written ?? null }, null, 2)
            : renderBump(plan, undefined).replace(
                /\u2014 dry run, nothing is written \(--open-prs opens the pull requests\)/,
                written
                  ? `\u2014 ${written.length} file(s) written in ${checkout}`
                  : "\u2014 dry run, nothing is written (--write rewrites the files in place)",
              ),
        );
        return bumpIncomplete(plan, undefined) ? 1 : 0;
      } catch (e) {
        io.err(`error: ${(e as Error).message}`);
        return 1;
      }
    }
    if (flags["open-prs"] === true && flags["dry-run"] === true) {
      io.err("error: --dry-run and --open-prs contradict each other");
      return 2;
    }
    const token = io.env.FACTORY_GITHUB_TOKEN ?? io.env.GITHUB_TOKEN;
    if (flags["open-prs"] === true && !token) {
      io.err(
        "error: --open-prs needs FACTORY_GITHUB_TOKEN (or GITHUB_TOKEN): a token that can write contents and pull requests in every repository of the fleet",
      );
      return 2;
    }
    const github = restGithub(containerDeps(io).fetch, token);
    try {
      const plan = await planBump({
        fleetFile: resolveFleetFile(flagString(flags, "fleet")),
        to,
        only: flagString(flags, "repos")?.split(",").filter(Boolean),
        widenRange: flags["widen-range"] === true,
        github,
        fetchText: fetchTextVia(containerDeps(io).fetch),
        env: io.env,
      });
      const outcomes =
        flags["open-prs"] === true
          ? await openBumpPrs(plan, github)
          : undefined;
      io.out(
        flags.json
          ? JSON.stringify({ ...plan, outcomes: outcomes ?? null }, null, 2)
          : renderBump(plan, outcomes),
      );
      return bumpIncomplete(plan, outcomes) ? 1 : 0;
    } catch (e) {
      io.err(`error: ${(e as Error).message}`);
      return 1;
    }
  }

  if (key === "fleet sync") {
    const host = flagString(flags, "host");
    const h = hostOption(io, host);
    if (h === null) return 1;
    const deps = containerDeps(io);
    let r: FleetSyncResult;
    try {
      r = await fleetSync(
        {
          fleetPath: resolveFleetFile(flagString(flags, "fleet")),
          ...(h.hostSpec ? { hostSpec: h.hostSpec } : {}),
        },
        deps,
      );
    } catch (e) {
      if (e instanceof FleetSyncError) {
        appendSummary(io, e.result.summary);
        io.err(`error: ${e.message}`);
        io.out(e.result.summary.replace(/\n$/, ""));
        return 1;
      }
      throw e;
    }
    appendSummary(io, r.summary);
    for (const i of r.items)
      io.out(`${i.outcome}: ${i.project} (${i.user}, ${i.repo}) ${i.detail}`);
    io.out(r.summary.replace(/\n$/, ""));
    return 0;
  }

  if (key === "host outputs") {
    // The stack's outputs as an independent reader sees them (never decrypted),
    // for the workflow's outputs gate.
    const id = flagString(flags, "host");
    if (!id) {
      io.err("error: host outputs needs --host <id>");
      return 2;
    }
    const deps = engineDeps(io);
    const spec = loadHostSpec(id, deps.root);
    const state = await openState(spec, deps);
    const exported = await infraForHost(spec, state).exportState();
    io.out(JSON.stringify(rootOutputs(exported)));
    return 0;
  }

  if (key === "host diagnostics") {
    const id = flagString(flags, "host");
    if (!id) {
      io.err("error: host diagnostics needs --host <id>");
      return 2;
    }
    const deps = engineDeps(io);
    await hostDiagnostics(loadHostSpec(id, deps.root), deps);
    io.out(`host ${id} diagnostics complete`);
    return 0;
  }

  if (key === "host trust") {
    const id = flagString(flags, "host");
    if (!id) {
      io.err("error: host trust needs --host <id> [--fingerprint SHA256:…]");
      return 2;
    }
    const fingerprint = flagString(flags, "fingerprint");
    const deps = engineDeps(io);
    const r = await hostTrust(loadHostSpec(id, deps.root), deps, {
      ...(fingerprint ? { fingerprint } : {}),
    });
    io.out(`host ${id}: trusted host key ${r.fingerprint} (reached ${r.via})`);
    return 0;
  }

  if (key === "host up" || key === "host down" || key === "host converge") {
    const id = flagString(flags, "host");
    if (!id) {
      io.err(`error: ${key} needs --host <id>`);
      return 2;
    }
    const deps = engineDeps(io);
    const spec = loadHostSpec(id, deps.root);
    if (key === "host up" || key === "host converge") {
      // gateway admits the people who can push the FLEET's repositories, so a
      // host carrying a `gateway:` block converges from the fleet file too.
      // Its repository list is read offline (no ref resolved); the ONE
      // online read is each enabled entry's dev-container file, for the
      // connect-capable MCP servers the gateway is the OAuth client of
      // (host/connect.ts) — a file that does not resolve is a warning (that
      // member's problem), a file that cannot be read stops the verb.
      const fleetPath = path.resolve(
        resolveFleetFile(flagString(flags, "fleet")),
      );
      let fleet: HostVerbOptions["fleet"];
      let connect: HostVerbOptions["connect"];
      if (spec.gateway && !spec.gateway.remote) {
        if (!fs.existsSync(fleetPath)) {
          io.err(
            `error: host ${spec.id} has a \`gateway:\` block, which admits people by push access to the fleet's repositories, and ${fleetPath} does not exist — pass --fleet <${FLEET_FILE}>`,
          );
          return 2;
        }
        const parsed = parseFleetText(
          fs.readFileSync(fleetPath, "utf8"),
          fleetPath,
        );
        if (!parsed.fleet) {
          for (const e of parsed.errors) io.err(`error: ${e}`);
          return 1;
        }
        const read = await readGatewayConnect(parsed.fleet, {
          baseDir: path.dirname(fleetPath),
          label: fleetPath,
          host: { spec, source: `hosts/${spec.id}.yml` },
          resolvers: { env: io.env, fetchText: fetchTextVia(deps.fetch) },
        });
        for (const w of read.warnings) io.err(`warning: ${w}`);
        if (read.errors.length) {
          for (const e of read.errors) io.err(`error: ${e}`);
          return 1;
        }
        fleet = read.fleet;
        connect = read.connect;
      }
      const opts: HostVerbOptions = {
        sysbox: flags.sysbox === true,
        ...(fleet ? { fleet } : {}),
        ...(connect ? { connect } : {}),
      };
      if (key === "host up") {
        const outputs = await hostUp(spec, deps, opts);
        io.out(
          `host ${spec.id} is up: serverIp=${String(outputs.serverIp)}${outputs.tunnelId ? ` tunnelId=${String(outputs.tunnelId)}` : ""}`,
        );
        const records = manualDnsRecords(spec, String(outputs.serverIp));
        if (records.length)
          io.out(
            `dns: you manage the names, so create ${records.length > 1 ? "these records" : "this record"} at your DNS host (a certificate is requested the first time each name is visited):\n${records.map((r) => `  ${r}`).join("\n")}`,
          );
      } else {
        await hostConverge(spec, deps, opts);
        io.out(`host ${spec.id} converged`);
      }
    } else {
      const steps = await hostDown(spec, deps, {
        dryRun: flags["dry-run"] === true,
      });
      io.out(
        flags["dry-run"] === true
          ? `host ${spec.id} down --dry-run: ${steps.length} step(s):\n${steps.map((s) => `  ${s[0]} ${s[2]}`).join("\n")}`
          : `host ${spec.id} is down`,
      );
    }
    return 0;
  }

  if (key === "resources destroy") {
    const id = flagString(flags, "host");
    const name = flagString(flags, "name");
    if (!id || !name) {
      io.err("error: resources destroy needs --host <id> --name <resource>");
      return 2;
    }
    const deps = engineDeps(io);
    await resourcesDestroy(loadHostSpec(id, deps.root), name, deps);
    return 0;
  }

  if (key === "tailnet cleanup") {
    const id = flagString(flags, "host");
    const raw = flagString(flags, "names");
    const names = raw
      ? raw
          .split(",")
          .map((name) => name.trim())
          .filter(Boolean)
      : [];
    if (!id || !names.length) {
      io.err("error: tailnet cleanup needs --host <id> --names <name,...>");
      return 2;
    }
    const result = await tailnetCleanup(
      loadHostSpec(id, engineDeps(io).root),
      names,
      engineDeps(io),
    );
    for (const name of result.removed) io.out(`removed tailnet device ${name}`);
    for (const name of result.failed)
      io.err(`warning: failed to remove tailnet device ${name}`);
    if (result.failed.length) return 1;
    io.out(
      result.removed.length
        ? `tailnet cleanup removed ${result.removed.length} device(s)`
        : "tailnet cleanup found no matching devices",
    );
    return 0;
  }

  if (key === "secrets import") {
    const id = flagString(flags, "host");
    const file = flagString(flags, "env-file");
    const fromEnv = flags["from-env"] === true;
    if (!id || (!file && !fromEnv) || (file && fromEnv)) {
      io.err(
        "error: secrets import needs --host <id> and one of --env-file <file> or --from-env [--map <secret>=<VARIABLE>,…] [--dry-run] [--overwrite] [--mint]",
      );
      return 2;
    }
    const map: Record<string, string> = {};
    for (const pair of (flagString(flags, "map") ?? "")
      .split(",")
      .filter(Boolean)) {
      const eq = pair.indexOf("=");
      if (eq < 1 || eq === pair.length - 1) {
        io.err(`error: --map takes <secret>=<VARIABLE> pairs, not \`${pair}\``);
        return 2;
      }
      map[pair.slice(0, eq)] = pair.slice(eq + 1);
    }
    const deps = engineDeps(io);
    const importSpec = loadHostSpec(id, deps.root);
    // Temporary credentials stop working when their session ends; the store keeps what it is given.
    if (fromEnv && (io.env.AWS_SESSION_TOKEN ?? "") !== "")
      io.err(
        "warning: AWS_SESSION_TOKEN is set, so the AWS keys in this shell are temporary: the token is not stored and the keys stop working when the session ends. Import an IAM user's access key instead.",
      );
    const result = await importSecrets(importSpec, deps, {
      ...(file ? { file } : { env: io.env }),
      map,
      dryRun: flags["dry-run"] === true,
      overwrite: flags.overwrite === true,
    });
    // `--mint`: the gateway secrets the engine generates (the broker key)
    // are not the owner's to bring; mint each one the store does not hold.
    // They are never in `missing` for that reason, so mint before judging.
    if (flags.mint === true && !result.dryRun) {
      const minted = await mintMissingGatewaySecrets(importSpec, deps);
      for (const name of minted) io.out(`minted ${name}`);
      result.missing = result.missing.filter((n) => !minted.includes(n));
    }
    io.out(renderImport(result, id));
    return result.missing.length ? 1 : 0;
  }

  if (key === "secrets inbox") {
    const sub = positional[2];
    if (sub === "open" || sub === "accept") {
      const id = flagString(flags, "host");
      if (!id) {
        io.err(
          sub === "open"
            ? "error: secrets inbox open needs --host <id>"
            : "error: secrets inbox accept needs --host <id>",
        );
        return 2;
      }
      const deps = engineDeps(io);
      const spec = loadHostSpec(id, deps.root);
      if (sub === "open") {
        // The names the seal link is made for: the ones given, or with --missing every credential a
        // person creates in a vendor's console that the store does not hold yet (the plan's last group).
        let names = (flagString(flags, "name") ?? "")
          .split(",")
          .map((n) => n.trim())
          .filter(Boolean);
        if (flags.missing) {
          if (names.length) {
            io.err(
              "error: secrets inbox open takes --name or --missing, not both",
            );
            return 2;
          }
          const todo = (await setupPlan(spec, deps)).rows.filter(
            (r) => r.method === "console" && r.state !== "stored",
          );
          if (!todo.length) {
            io.out(
              `nothing to seal: every credential host ${id} reads from a vendor's console is stored`,
            );
            return 0;
          }
          for (const r of todo)
            io.out(
              `seal for: ${r.name}: ${r.what}${r.scope ? ` (permissions: ${r.scope})` : ""}`,
            );
          names = todo.map((r) => r.name);
        }
        const page = flagString(flags, "page") ?? SEAL_PAGE_DEFAULT;
        if (!names.length) {
          io.err(
            "error: secrets inbox open needs --name <NAME>[,<NAME>…] or --missing",
          );
          return 2;
        }
        const returnTo = flagString(flags, "return");
        if (!returnTo) {
          io.err(
            "error: secrets inbox open needs --return <owner/repo[@branch]>: the HQ repository the page sends the sealed file to",
          );
          return 2;
        }
        // Validated before a key is stored, like the names.
        const to = parseSealReturn(returnTo, id);
        const { publicKey } = await inboxOpen(spec, deps, names);
        io.out(`inbox public key: ${publicKey}`);
        io.out(`seal link: ${sealLink(page, publicKey, names, to)}`);
        io.out(
          `Next: open the link, fill in the fields, tap Seal, then Send and Commit. That push runs \`secrets inbox accept --host ${id}\`. The key works once.`,
        );
        return 0;
      }
      // The HQ folder is the one that holds hosts/<id>.yml.
      const hq = path.dirname(path.dirname(hostSpecPath(id, deps.root)));
      const { stored, stale } = await inboxAccept(spec, hq, deps);
      for (const x of stored) io.out(`stored ${x.name} (${x.bytes} bytes)`);
      for (const f of stale)
        io.out(
          `stale: inbox/${spec.id}/${f} is not sealed to the open key: it is never opened, delete it`,
        );
      if (!stored.length)
        io.out(
          `nothing pending for host ${spec.id}: no sealed file for the open key`,
        );
      return 0;
    }
    io.err("error: secrets inbox needs open --host <id> or accept --host <id>");
    return 2;
  }

  if (key === "secrets set") {
    const name = positional[2];
    const id = flagString(flags, "host");
    if (!name || !id) {
      io.err(
        "error: secrets set needs <NAME> --host <id> [--developer <login>] (value on stdin)",
      );
      return 2;
    }
    // `--developer <login>`: the per-developer name (`NAME__<LOGIN>`), the
    // only name a `perDeveloper` egress secret is ever read under.
    const developer = flags.developer;
    if (developer !== undefined && (developer === true || !developer.trim())) {
      io.err("error: secrets set --developer needs a GitHub login");
      return 2;
    }
    const stored =
      developer === undefined ? name : perDeveloperSecretName(name, developer);
    const deps = engineDeps(io);
    const value = (await (io.readStdin ?? defaultReadStdin)()).replace(
      /\r?\n$/,
      "",
    );
    if (!value) {
      io.err("error: secrets set read an empty value from stdin");
      return 2;
    }
    await secretsSet(loadHostSpec(id, deps.root), stored, value, deps);
    return 0;
  }

  if (key === "secrets schema") {
    const id = flagString(flags, "host");
    if (!id) {
      io.err("error: secrets schema needs --host <id>");
      return 2;
    }
    io.out(renderVarlockSchema(loadHostSpec(id, engineDeps(io).root)));
    return 0;
  }

  if (key === "secrets list") {
    const id = flagString(flags, "host");
    if (!id) {
      io.err("error: secrets list needs --host <id>");
      return 2;
    }
    const deps = engineDeps(io);
    const names = await secretsList(loadHostSpec(id, deps.root), deps);
    for (const stored of names) {
      const dev = parsePerDeveloperSecretName(stored);
      io.out(
        dev ? `${dev.name} (developer ${dev.developer})\n` : `${stored}\n`,
      );
    }
    return 0;
  }

  if (key.startsWith("infra ")) {
    const config = flagString(flags, "config");
    const stage = flagString(flags, "stage");
    if (key === "infra previews") {
      if (!config) {
        io.err("error: infra previews needs --config <orchestrator.config.ts>");
        return 2;
      }
      return infraPreviewsVerb(
        {
          config,
          expired: flags.expired === true,
          remove: flags.remove === true,
          yes: flags.yes === true,
          json: flags.json === true,
        },
        io,
      );
    }
    if (key === "infra static-contract") {
      if (!config) {
        io.err(
          "error: infra static-contract needs --config <orchestrator.config.ts>",
        );
        return 2;
      }
      try {
        const contract = buildStaticContract(
          await loadDefinition(path.resolve(config)),
          toolkitVersion(),
        );
        if (contract === undefined) {
          io.err(
            `${path.basename(config)} declares no static block: nothing to publish`,
          );
          return 3;
        }
        const text = `${JSON.stringify(contract, null, 2)}\n`;
        const out = flagString(flags, "out");
        if (out) fs.writeFileSync(path.resolve(out), text);
        else io.out(text);
        return 0;
      } catch (e) {
        io.err(`error: ${(e as Error).message}`);
        return 1;
      }
    }
    if (!config || !stage) {
      io.err(
        `error: ${key} needs --config <orchestrator.config.ts> --stage <stage>`,
      );
      return 2;
    }
    if (key === "infra token-check")
      return infraTokenCheckVerb(
        { config, stage, json: flags.json === true },
        io,
      );
    if (key === "infra worker") {
      if (positional[2] !== "inspect") {
        io.err("error: infra worker inspect --config … --stage …");
        return 2;
      }
      const account = flagString(flags, "account");
      return infraWorkerInspectVerb(
        {
          config,
          stage,
          only: (flagString(flags, "only") ?? "")
            .split(",")
            .map((n) => n.trim())
            .filter(Boolean),
          accountSecret:
            flagString(flags, "account-secret") ?? "cloudflareAccountId",
          tokenSecret:
            flagString(flags, "token-secret") ?? "cloudflareApiToken",
          ...(account !== undefined ? { account } : {}),
          json: flags.json === true,
        },
        io,
      );
    }
    if (key === "infra unlock") {
      const confirm = flagString(flags, "confirm");
      return infraUnlockVerb(
        {
          config,
          stage,
          yes: flags.yes === true,
          ...(confirm !== undefined ? { confirm } : {}),
        },
        io,
      );
    }
    // `infra stage`: read the declaration only (no state, no credential).
    if (key === "infra stage") {
      try {
        io.out(
          `${JSON.stringify(classifyStage(await loadDefinition(path.resolve(config)), stage))}\n`,
        );
        return 0;
      } catch (e) {
        io.err(`error: ${(e as Error).message}`);
        return 1;
      }
    }
    // `infra secrets <set|get> …`: positional is [infra, secrets, <sub>, <name>],
    // checked before the config is bundled so a typo costs nothing.
    const secretsSub = key === "infra secrets" ? positional[2] : undefined;
    // `check` and `ensure` work over the declared secrets (infra/secrets-verbs.ts).
    if (secretsSub === "check" || secretsSub === "ensure")
      return secretsSchemaVerb(
        secretsSub,
        { config, stage, flags },
        {
          out: io.out,
          err: io.err,
          env: io.env,
          infraRun: io.infraRun,
        },
      );
    if (key === "infra secrets") {
      if (secretsSub === "get") {
        if (
          !positional[3] ||
          !/^[A-Za-z][A-Za-z0-9_]*$/.test(positional[3]) ||
          !flagString(flags, "out")
        ) {
          io.err(
            "error: infra secrets get <NAME> --out <file> --config … --stage …",
          );
          return 2;
        }
      } else if (
        secretsSub !== "set" ||
        !positional[3] ||
        !/^[A-Za-z][A-Za-z0-9_]*$/.test(positional[3])
      ) {
        io.err(
          "error: infra secrets set <NAME> --config … --stage … (value on stdin)",
        );
        return 2;
      }
    }
    const infra = await openRepoInfra({
      config: path.resolve(config),
      stage,
      env: io.env,
      log: (l) => io.out(l),
      ...(io.infraRun ? { run: io.infraRun } : {}),
    });
    if (key === "infra secrets" && secretsSub === "get") {
      const name = positional[3] as string;
      const value = (await infra.secretsEnv())[name];
      if (value === undefined) {
        io.err(
          `error: ${name} is not stored for ${infra.definition.name}/${stage}`,
        );
        return 1;
      }
      writeSecretFile(
        path.resolve(flagString(flags, "out") as string),
        value,
        io.out,
      );
      io.out(`secret ${name} written to ${flagString(flags, "out")}`);
      return 0;
    }
    if (key === "infra secrets") {
      const name = positional[3] as string;
      // `--all-stages`: the value is the app-wide default every stage reads
      // until a stage stores its own (the store's fallback); without it the
      // value belongs to this stage alone.
      const everyStage = flags["all-stages"] === true;
      const where = everyStage
        ? `${infra.definition.name} (every stage)`
        : `${infra.definition.name}/${stage}`;
      // `--if-absent`: a stored value is never replaced (a re-run of a
      // bootstrap must not rotate a key the host already holds).
      if (flags["if-absent"]) {
        const held = everyStage
          ? await infra.driver.listFallbackSecrets()
          : await infra.driver.listSecrets();
        if (held[encodeSecretName(name)] !== undefined) {
          io.out(`secret ${name} already set for ${where}`);
          return 0;
        }
      }
      const value = (await (io.readStdin ?? defaultReadStdin)()).replace(
        /\r?\n$/,
        "",
      );
      if (!value) {
        io.err("error: infra secrets set read an empty value from stdin");
        return 2;
      }
      await infra.driver.setSecret(encodeSecretName(name), wrapValue(value), {
        fallback: everyStage,
      });
      io.out(`secret ${name} set for ${where}`);
      return 0;
    }
    // The preflight: every secret the repository declares as required is held, or nothing is planned.
    if (key === "infra diff" || key === "infra deploy") {
      const pre = await preflightSecrets(infra, { config, stage });
      if (!pre.ok) {
        io.err(`error: ${pre.message}`);
        return 1;
      }
    }
    const allow = (flagString(flags, "allow-destroy") ?? "")
      .split(",")
      .filter(Boolean);
    // `--import name=id,name=id`: adopt live resources the program declares
    // (the logical name, then the provider's id) instead of creating them.
    const imports: Record<string, string> = {};
    for (const pair of (flagString(flags, "import") ?? "")
      .split(",")
      .filter(Boolean)) {
      const at = pair.indexOf("=");
      if (at < 1 || at === pair.length - 1) {
        io.err(`error: --import wants name=id pairs, got \`${pair}\``);
        return 2;
      }
      imports[pair.slice(0, at)] = pair.slice(at + 1);
    }
    const importMap = Object.keys(imports).length ? imports : undefined;
    // `--policy <factory.yml>`: the organisation's `policy:` block, checked beside the built-in rules.
    let policyData: FleetPolicy | undefined;
    const policyFile = flagString(flags, "policy");
    if (policyFile) {
      const parsed = parseFleetText(
        fs.readFileSync(path.resolve(policyFile), "utf8"),
        policyFile,
      );
      if (!parsed.fleet) {
        io.err(`error: ${parsed.errors.join("\n")}`);
        return 2;
      }
      policyData = parsed.fleet.policy;
    }
    const policy = {
      allowDestroy: allow,
      ...(policyData ? { data: policyData } : {}),
    };
    if (key === "infra drift") {
      const report = await detectDrift(infra, {
        policy,
        ...(importMap ? { imports: importMap } : {}),
      });
      for (const l of renderDrift(report)) io.out(l);
      const summaryOut = flagString(flags, "summary-out");
      if (summaryOut) {
        fs.writeFileSync(path.resolve(summaryOut), renderDriftSummary(report));
        io.out(`wrote the drift summary to ${summaryOut}`);
      }
      // 0 clean, 2 drift (1 stays the error exit, as everywhere).
      return report.drifted ? 2 : 0;
    }
    const { events, violations } = await diffWithPolicy(infra, {
      policy,
      ...(importMap ? { imports: importMap } : {}),
    });
    for (const e of events) {
      // The properties whose inputs differ, so a reviewer can see what an update changes.
      const props = e.diffs && e.diffs.length ? ` (${e.diffs.join(", ")})` : "";
      io.out(`${e.op} ${e.type} ${e.urn.split("::").pop()}${props}`);
    }
    if (key === "infra diff") {
      if (violations.length) {
        io.err(
          `policy: ${violations.length} violation(s)\n${renderViolations(violations)}`,
        );
        return 1;
      }
      io.out(
        `${infra.definition.name}/${stage}: ${events.length} step(s), policy ok`,
      );
      return 0;
    }
    if (key === "infra deploy") {
      if (violations.length) {
        io.err(
          `policy: ${violations.length} violation(s), nothing applied\n${renderViolations(violations)}`,
        );
        return 1;
      }
      const envOut = flagString(flags, "env-out");
      if (envOut) infra.driver.clearEnv();
      const outputs = await infra.driver.deploy(
        await programEnv(infra, importMap, {
          policy,
          ...(envOut ? { envFile: infra.driver.envFile() } : {}),
        }),
      );
      assertNoSecretOutputs(outputs, await infra.credentialValues());
      // Other apps in this state account may read these (`ctx.output`).
      await infra.publishOutputs(outputs);
      if (envOut) {
        const env = infra.driver.readEnv();
        const format = flagString(flags, "env-format") ?? "shell";
        if (format !== "shell" && format !== "docker") {
          io.err("error: --env-format is `shell` (default) or `docker`");
          return 2;
        }
        writeEnvFile(envOut, env, io.out, format);
        io.out(`wrote ${Object.keys(env).length} variable(s) to ${envOut}`);
      }
      const outputsOut = flagString(flags, "outputs-out");
      if (outputsOut) {
        fs.writeFileSync(
          path.resolve(outputsOut),
          `${JSON.stringify(outputs, null, 2)}\n`,
          { mode: 0o600 },
        );
        io.out(`wrote the outputs to ${outputsOut}`);
      }
      io.out(
        `${infra.definition.name}/${stage} deployed: ${Object.keys(outputs).join(", ") || "no outputs"}`,
      );
      return 0;
    }
    if (key === "infra remove") {
      try {
        io.out(
          await removeStage(infra, allow, {
            env: io.env,
            ...(io.fetch ? { fetch: io.fetch } : {}),
            log: io.out,
          }),
        );
      } catch (e) {
        if (!(e instanceof ProtectedStageError)) throw e;
        io.err(`error: ${e.message}`);
        return 1;
      }
      return 0;
    }
    io.err(`error: unknown verb ${key}`);
    return 2;
  }

  if (key === "secrets rotate") {
    const name = positional[2];
    const id = flagString(flags, "host");
    if (!name || !id) {
      io.err("error: secrets rotate needs <NAME> --host <id> [--yes]");
      return 2;
    }
    const deps = engineDeps(io);
    try {
      const r = await secretsRotate(
        loadHostSpec(id, deps.root),
        name,
        { yes: flags.yes === true || flags.yes === "true" },
        deps,
      );
      io.out(
        `rotated ${r.env} (${r.name}); the new value is in the secrets provider and was not printed\n`,
      );
      if (r.impact) io.out(`effect: ${r.impact}\n`);
      io.out(`publish it: ${r.converge}\n`);
      return 0;
    } catch (e) {
      io.err(`error: ${(e as Error).message}`);
      return 1;
    }
  }

  if (
    key === "container provision" ||
    key === "container access-check" ||
    key === "container sync" ||
    key === "container teardown" ||
    key === "container purge" ||
    key === "container select"
  ) {
    const deps = containerDeps(io);
    const accessCheck = key === "container access-check";
    const verb = (
      accessCheck ? "provision" : key.slice("container ".length)
    ) as ContainerVerb;
    const loaded = await loadContainerInput({
      manifestPath: flagString(flags, "repo"),
      host: flagString(flags, "host"),
      user: flagString(flags, "user"),
      entry: flagString(flags, "entry"),
      verb,
      env: io.env,
      root: deps.root,
      resolvers: { fetchText: fetchTextVia(deps.fetch) },
      deps,
    });
    for (const w of loaded.warnings) io.err(`warning: ${w}`);
    if (!loaded.ok) {
      for (const e of loaded.errors) io.err(`error: ${e}`);
      return loaded.errors.some((e) =>
        /--user|not a GitHub login|needs --entry/.test(e),
      )
        ? 2
        : 1;
    }
    const by = flagString(flags, "by");
    if (by !== undefined && !GITHUB_LOGIN_PATTERN.test(by)) {
      io.err(`error: --by \`${by}\` is not a GitHub login`);
      return 2;
    }
    if (accessCheck && by !== undefined) {
      io.err("error: container access-check does not accept --by");
      return 2;
    }
    if (isPodInput(loaded.input)) {
      const podInput = by ? { ...loaded.input, by } : loaded.input;
      let podSummary: string;
      if (accessCheck) {
        const checked = await checkPodBrokerAccess(podInput, deps);
        io.out(
          `pod ${checked.pod.project}: gateway confirmed write access for ${checked.login} to ${checked.repos.join(", ")}`,
        );
        return 0;
      } else if (key === "container provision") {
        const r = await provisionPod(podInput, deps);
        podSummary = r.summary;
        io.out(
          `pod ${r.pod.project} provisioned for ${r.pod.user}: https://${r.pod.apex} → ${r.pod.selected} (ssh ${r.pod.tailscaleHostname}; ${r.members.map((m) => `${m.plan.service} :${m.plan.sshPort}`).join(", ")})`,
        );
      } else if (key === "container select") {
        const r = await selectPod(podInput, deps);
        podSummary = r.summary;
        io.out(
          `pod ${r.pod.project} now shows ${r.member.plan.slug}: https://${r.pod.apex} (ssh ${r.pod.tailscaleHostname} → :${r.member.plan.sshPort})`,
        );
      } else if (key === "container sync") {
        const r = await syncPod(podInput, deps, {
          branch: flagString(flags, "branch"),
        });
        podSummary = r.summary;
        io.out(
          `pod ${r.pod.project} synced: ${r.members.map((m) => `${m.member.plan.service}@${m.branch}`).join(", ")}`,
        );
      } else {
        const r = await (key === "container purge" ? purgePod : teardownPod)(
          podInput,
          deps,
        );
        podSummary = r.summary;
        io.out(
          `pod ${r.pod.project} ${r.volumesRemoved ? "purged (volumes removed)" : "torn down (volumes kept)"}`,
        );
      }
      appendSummary(io, podSummary);
      io.out(podSummary.replace(/\n$/, ""));
      return 0;
    }
    if (accessCheck) {
      io.err(
        "error: container access-check needs a fleet file with a `pod:` block",
      );
      return 2;
    }
    if (key === "container select") {
      io.err("error: container select needs a fleet file with a `pod:` block");
      return 2;
    }
    const input = by ? { ...loaded.input, by } : loaded.input;
    let summary: string;
    if (key === "container provision") {
      const r = await provision(input, deps);
      summary = r.summary;
      io.out(
        `container ${r.plan.project} provisioned for ${r.plan.user}: https://${r.plan.hostname}${r.plan.tailscaleHostname ? ` (ssh ${input.manifest.repo.user}@${r.plan.tailscaleHostname})` : ""}`,
      );
    } else if (key === "container sync") {
      const r = await sync(input, deps, {
        branch: flagString(flags, "branch"),
      });
      summary = r.summary;
      io.out(`container ${r.plan.project} synced to ${r.branch}`);
    } else {
      const r = await (key === "container purge" ? purge : teardown)(
        input,
        deps,
      );
      summary = r.summary;
      io.out(
        `container ${r.plan.project} ${r.volumesRemoved ? "purged (volumes removed)" : "torn down (volumes kept)"}`,
      );
    }
    // The onboarding card goes to the job summary and stdout ONLY —
    // never to a coordination lane (the runner holds no key).
    appendSummary(io, summary);
    io.out(summary.replace(/\n$/, ""));
    return 0;
  }

  io.err(`orchestrator: unknown verb \`${positional.join(" ")}\`\n`);
  io.err(USAGE);
  return 2;
}

/**
 * `--host` takes what every verb's `--host` takes: a host id
 * (`hosts/<id>.yml` under FACTORY_ROOT), a path to a .yml, or one of the
 * `host.ref` (a path or a repository reference) — so the reusable workflow passes its `host` input
 * to `validate`, `plan` and the verb verbatim. `null` = the id
 * did not load (already reported).
 */
function hostOption(
  io: Io,
  host: string | undefined,
): { hostSpec?: { spec: HostSpec; source: string }; hostRef?: string } | null {
  if (!host) return {};
  if (isHostRefForm(host)) return { hostRef: host };
  const root = engineDeps(io).root;
  try {
    return {
      hostSpec: {
        spec: loadHostSpec(host, root),
        source: hostSpecPath(host, root),
      },
    };
  } catch (e) {
    io.err(`error: ${(e as Error).message}`);
    return null;
  }
}

/**
 * `plan` on a fleet WITHOUT a `pod:` block: refused by kind (the file lists
 * repos; a developer's container there is one entry's devcontainer.json).
 */
function podlessFleetError(file: string): string {
  return `${path.resolve(file)} is a fleet file (\`version: 1\`) without a \`pod:\` block — it lists repos, one container per developer per repo, and \`plan\` renders ONE developer's container or pod. Plan an entry's own .devcontainer/devcontainer.json with --host, or add \`pod:\` (docs/fleet.md) to plan the developer's pod`;
}

/** True when the file parses as YAML with `version: 1` and no `pod:` — decided from the text alone, before any read. */
function podlessFleet(file: string): boolean {
  try {
    const raw = yaml.parse(fs.readFileSync(path.resolve(file), "utf8")) as
      | { version?: unknown; pod?: unknown }
      | null
      | undefined;
    return (
      typeof raw === "object" &&
      raw !== null &&
      raw.version === 2 &&
      !("pod" in raw)
    );
  } catch {
    // Unreadable or not YAML: validateFile reports it, by name.
    return false;
  }
}

function appendSummary(io: Io, summary: string): void {
  if (!io.env.GITHUB_STEP_SUMMARY) return;
  try {
    fs.appendFileSync(io.env.GITHUB_STEP_SUMMARY, summary);
  } catch (e) {
    io.err(
      `warning: could not append the job summary: ${(e as Error).message}`,
    );
  }
}

/** The `init host` flags, read once for `init host` and for `bootstrap`. */
/**
 * `--account` is the Cloudflare account that holds the state and the edge. When it is not given and the shell holds
 * the account's token, ask Cloudflare whose it is: one account means that is the answer.
 */
async function withAccountFromToken(
  o: InitHostOptions,
  io: Io,
  fetch: FetchLike,
): Promise<InitHostOptions> {
  const needsAccount = o.profile === "hetzner" || o.state === "cloudflare";
  if (o.account || !needsAccount) return o;
  const found = await edgeAccountFromEnv(io.env, fetch);
  if (!found) return o;
  io.err(
    `using the one Cloudflare account this token sees${found.name ? `: ${found.name}` : ""} (pass --account to name another)`,
  );
  return { ...o, account: found.id };
}

function hostInitOptions(
  flags: Record<string, string | true>,
): InitHostOptions {
  const str = (n: string) => flagString(flags, n);
  return {
    dir: str("dir") ?? ".",
    profile: str("profile"),
    id: str("id"),
    zone: str("zone"),
    email: str("email"),
    address: str("address"),
    sshUser: str("ssh-user"),
    state: str("state"),
    region: str("region"),
    instanceType: str("instance-type"),
    hostedZone: str("hosted-zone"),
    account: str("account"),
    serverType: str("server-type"),
    location: str("location"),
    tag: str("tag"),
    gateway: flags.gateway === true,
    gatewayTag: str("gateway-tag"),
    imageNamespace: str("image-namespace"),
    privateImages: flags["private-images"] === true,
  };
}

/** The `init fleet` flags, read once for `init fleet` and for `bootstrap` (which names the host itself). */
function fleetInitOptions(
  flags: Record<string, string | true>,
  argv: string[],
  host?: string,
): InitFleetOptions {
  const str = (n: string) => flagString(flags, n);
  return {
    dir: str("dir") ?? FLEET_DIR,
    host: host ?? str("host"),
    repos: listFlag(argv, "repo"),
    workspaces: listFlag(argv, "workspace"),
    default: str("default"),
    users: listFlag(argv, "users"),
    org: str("org"),
  };
}

function engineDeps(io: Io): HostEngineDeps {
  return io.engineDeps ?? { ...defaultDeps(io.env), log: io.out };
}

function containerDeps(io: Io): ContainerDeps {
  return io.containerDeps ?? { ...defaultContainerDeps(io.env), log: io.out };
}

async function defaultReadStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

/** Process entrypoint: real stdio, real env, exit code = `run`'s. Called by bin/orchestrator.js. */
export function main(argv: string[] = process.argv.slice(2)): void {
  run(argv, {
    out: (s) => process.stdout.write(`${s}\n`),
    err: (s) => process.stderr.write(`${s}\n`),
    env: process.env,
  }).then(
    (code) => process.exit(code),
    (e) => {
      process.stderr.write(
        e instanceof ActionNeededError
          ? `error: ${e.message}\n`
          : `orchestrator: ${(e as Error).stack ?? e}\n`,
      );
      process.exit(1);
    },
  );
}

if (require.main === module) main();
