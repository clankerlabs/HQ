# Upgrading

Each commit on `main` is one release. Its subject is `release <tag>`, its body lists the changes since the
release before it, and its last line names the source tag. The same list is the newest section of
[CHANGELOG.md](CHANGELOG.md).

## Take a release into your copy

If your copy was cloned from this repository:

```sh
git pull --ff-only        # the new release is the next commit
pnpm install --frozen-lockfile
pnpm run verify
```

If you keep your own changes in your copy, merge the release instead of pulling:

```sh
git remote add upstream https://github.com/<owner>/hq.git   # once
git fetch upstream
git merge upstream/main
```

Files you changed are merged by git like any other; the files the orchestrator owns (`orchestrator-deploy.yml`,
the engine, the image sources, the actions) are the ones a release changes. Keep your own repositories' files (`.hq/`,
`.devcontainer/`, `orchestrator.config.ts`) out of the orchestrator's directories so a merge never
has to touch them.

## Your HQ is its own repository

The fleet file is `.hq/factory.yml` and the host specs are `.hq/hosts/<id>.yml`. A fleet file or a `hosts/` folder at
the root of a repository is not read, and there is no setting that picks another place. To move an HQ that
keeps them at the root, run this in that repository and commit:

```sh
mkdir -p .hq
git mv factory.yml .hq/factory.yml
git mv hosts .hq/hosts
```

The `host:` lines need no change, because they are relative to the fleet file. Checkouts go next to the
repository, at `../<name>`. `agentFiles` takes `pointer` (the default) or `none`; the engine writes
`.hq/AGENTS.md` and nothing else. The `managed-by` tags stored on existing resources change in place at the next
converge.

## The mechanism is now replicas

The mechanism that turns a release into a copy is the replicator feature (`hq replicator export|check|notes|publish`).
Each repository it publishes to is a **replica**, and a repository declares its replicas in the `replicas` block of its
`orchestrator.config.ts` ([Replicas](docs/replicas.md)). `hq standard sync --write` renders the workflow
`replicas.yml` from that block, one job per replica, named after it. The mechanism's earlier name
survives only in the aliases of the last item below. When you take the release that carries the change:

- **`replica.json`.** The file that says who a copy of the engine is was `distribution.json`; it is now `replica.json`,
  with the same keys. Your copy arrives with the new file in the release commit and the old one is gone: nothing
  reads it. If you changed `distribution.json` (the image names, the docs URL, the brand), make the same change in
  `replica.json`. A workflow of your own that reads the file (`jq .baseImage distribution.json`) reads `replica.json`.
- **`.replica/source.json`.** The file a copy keeps about where it came from is `.replica/source.json`;
  `.distribution/source.json` is gone. Neither carries a commit id or a name of the source.
- **The App.** The GitHub App that publishes a replica has the purpose `replicator`
  (`hq setup app link --purpose replicator --repository <owner/name>`), and its stored values are `replicatorAppId`
  and `replicatorAppPrivateKey`. It holds four permissions on the one repository: Contents (read and write),
  Metadata (read), Workflows (read and write) and Actions (read and write). An App made with an earlier version holds
  Contents alone, and the copy's `.github/workflows` files need Workflows to be pushed, so it must accept the added
  permissions: open its settings, add Workflows and Actions at read and write, then have an owner of the account open
  the installation page and accept the request. `hq setup app link --purpose replicator --repository <owner/name>` says
  which permission is short and prints the page. The `release` App is unchanged (Contents and Metadata). See
  [GitHub Apps](docs/github-apps.md).
- **The workflow.** A repository that declares replicas has `replicas.yml`, rendered by `hq standard sync --write`.
  It starts on a release tag, and a dispatch with `dry_run` set to `true` shows the commit it would make and pushes
  nothing. A repository that declares none has no such file.
- **Aliases, for one release.** These earlier names are still read when the new ones are absent: the stored values
  `distributionAppId` and `distributionAppPrivateKey`, the App purpose `--purpose distribution`, and the marker
  `.distribution/source.json` of a copy published before the change. `hq doctor` warns while the stored values are
  in use. The release after the one that carries this change removes all three, and its notes say so. Store the
  App under the new names before then.

## One command: `hq`

`hq` is the one command of a copy: `pnpm hq <verb>`. It passes each verb to the part that owns it, the engine
or the board client, with the same arguments and exit code ([the command line](docs/cli.md)).

- `pnpm orchestrator <verb>` is `pnpm hq <verb>`; the verbs and their options are unchanged.
- `coordinator <verb>` is `hq <verb>`, and the verbs of a pod's repositories are under `hq pod`:
  `coordinator sync` is `hq pod sync` (also `status`, `json`, `add`, `rm`, `publish`, `peers`, `events`, `leave`).
- `hq status` and `hq doctor` report on both parts at once.
- `orchestrator` and `coordinator` stay as commands for one more release, so a workflow or script that calls them
  keeps working; move it to `hq` before the release after.
- An HQ in a repository beside a checkout of `hq` adds the script
  `"hq": "node ../<checkout>/packages/hq/bin/hq.mjs"` next to its `orchestrator` script.

## The engine's command and configuration are now `orchestrator`

CLANKER.NET is the replicator, made of orchestration and coordination. Its orchestration engine, its command line and its configuration
file were called `replicator`; they were renamed to `orchestrator`, and nothing keeps the old names. (`replicator`
now names only the feature that publishes a copy, `hq replicator`.)
When you take the release that carries the rename, in your own repositories:

- `replicator.config.ts` is `orchestrator.config.ts`; the engine's API import is `orchestrator`, not `replicator`.
- `pnpm replicator <verb>` is `pnpm orchestrator <verb>`; the verbs are unchanged. The engine's folder is
  `packages/orchestrator`.
- The environment variables `REPLICATOR_*` are `ORCHESTRATOR_*` (`REPLICATOR_STATE_TOKEN`,
  `ORCHESTRATOR_STATE_ACCOUNT`, `ORCHESTRATOR_WORKDIR`, ...).
- In a host spec, `state.provider: replicator` and the `state.replicator` block are `state.orchestrator`; in
  `.devcontainer/devcontainer.json`, `customizations.replicator` is `customizations.orchestrator`.
- The reusable workflows are `orchestrator-deploy.yml`, `orchestrator-host.yml`, `orchestrator-infra.yml`,
  `orchestrator-pod.yml` and `orchestrator-release.yml`, with the input `orchestrator_ref`; the action is
  `setup-orchestrator`. Run `orchestrator standard sync --write` to render the managed files again.
- The work folder is `.orchestrator/`, and the objects that hold a stage's outputs in the state bucket are
  `orchestrator-outputs/<app>/<stage>`: run one deploy of each stage and they are written again.
- A stage's state keeps its resources: the components carry the type they were stored under as an alias, so the
  first deploy after the rename plans no deletion. Read the plan once before you apply it.
- A host keeps its old firewall table `replicator_host` and unit `replicator-host-firewall.service` until you
  remove them (`systemctl disable --now replicator-host-firewall.service`, `nft delete table inet replicator_host`
  after a converge has written the new ones). Pods are recreated by their next sync, which gives their networks
  the new label.
- The mail service seals its messages under new labels. Deploy the mail service of the same release together
  with the engine your products use: a product still on an older engine cannot seal to it.

## Your HQ now builds its images

Earlier releases published the two images a host runs (`factory-base`, the developer container, and
`factory-gateway`, the sign-in and coordination server) to one registry namespace that every copy pulled from.
This release publishes none. Your HQ builds both itself, in your own account, from the engine at the commit it
pins, and keeps them in your own registry. They are private unless you change the package's own settings. What
to do when you take it, once:

1. In `orchestrator.config.ts`, set `standard.values.images` to `true`. Set `imagesNamespace` too when the
   images should go somewhere other than `ghcr.io/<owner of your HQ>`; the registry must be `ghcr.io`, because
   the workflow's own token is the only credential. Run `pnpm hq standard sync --write`: it renders
   the `images.yml` workflow.
2. Run the **Images** workflow once, from the default branch. It builds both images and pushes them with the
   exact tag of the release you pin (`vX.Y.Z`), and `factory-base` also gets the float `:<major>`. A later
   `pnpm hq fleet bump` moves the pin, and the same workflow runs on that push.
3. In each host spec, set `image.namespace` to the namespace the workflow pushed to, and give `image.pull.tokenFrom`
   a token with `read:packages` while the packages are private. `pnpm hq init host --image-namespace <namespace>`
   writes the block for a new host. Then move `gateway.imageTag` to a tag your HQ built.
4. In each repository whose container is built `FROM` the base image, or whose dev-container file names it in
   `image`, write your own namespace there. `pnpm hq init devcontainer --image-namespace <namespace>` writes the
   `image` of a new file.

For one release the old way keeps working: a host spec that sets no `image.namespace` still pulls from the
namespace in `replica.json` (`imageNamespace`), and `pnpm hq doctor` warns while a host relies on it. After
that release the default is gone and every host names its own namespace. Images already pulled are not removed,
and a host keeps running the tag it runs until you move its spec.

## What a release changes

Each release commit's body carries its release notes: the features, the fixes, and any step an operator must
take before the new release runs (a new secret to seed, a new host setting). Read them before you merge.

### Standards and rendered pipelines

- The standard sets are `repo` (the repository layout the engine ships) and `hq-repo` (the reference set that
  extends it); `standard.profile` in `orchestrator.config.ts` names one. The `hq` add-on of the fleet file is separate.
- The set renders the repository's own `.github/workflows/ci.yml` (and `deploy.yml` and `infra.yml` when the
  value `deploy` is `true`) from templates. Set `standard.values.engineRef` to the 40-character engine commit you
  run, then `orchestrator standard sync --write`. A workflow you keep as it is goes under `standard.own` with a
  reason. See `docs/standard.md`, "The pipeline" and "Change a default".

## Rolling back

Check out the previous release commit (`git log --oneline` shows the tags) and run the same steps. A host
keeps the image tag its spec names, so rolling a host back is a change to that spec, not to this copy: your
HQ's registry still holds every exact tag it built.
