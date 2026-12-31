---
title: Environments
description: Stand up a repository's staging and production, its sites and its storage from one file, with one command.
---

# Environments

A repository describes the infrastructure it needs in one file,
`orchestrator.config.ts`, and a person or a workflow runs it with one command
per stage. The same file builds `staging` and `production`, so the two never
drift apart.

```ts
import { orchestrator } from "@clankerlabs/orchestrator";

export default orchestrator.app({
  name: "acme",
  stages: { staging: {}, production: {} },
  run(ctx) {
    const host = orchestrator.hostnames("acme.example", ctx.stage, {
      labels: { staging: "next" },
    });
    new orchestrator.StaticSite("public", {
      accountId: ctx.secret("accountId"),
      project: ctx.stage === "production" ? "acme-public" : "acme-public-next",
      productionBranch: "main",
      domains: [host()],
    });
    new orchestrator.Bucket("uploads", {
      accountId: ctx.secret("accountId"),
      bucket: `acme-uploads-${ctx.stage}`,
    });
    return { site: host() };
  },
});
```

The package name in the first line is `@<owner>/orchestrator`: the scope is your own GitHub owner, and the
package is the one this repository carries in `packages/orchestrator`, so the import needs nothing installed from a registry.

Every option of the file is listed, with its default, in the
[configuration reference](configuration.md); complete files are in [Examples](examples.md).

## The stages

`stages` names every environment. `production` protects its data by default:
buckets, databases and sites are never deleted or replaced by a deploy, only by
[removing the stage](#removing-a-stage). Any other stage is disposable. A stage can
set `protect` itself.

`run(ctx)` builds one stage. It receives:

- `ctx.stage` and `ctx.app`, to name things;
- `ctx.protect`, whether this stage's data is protected;
- `ctx.preview`, whether this stage is a [preview](#previews) (one per pull request);
- `ctx.secret(name)`, a value you stored for this stage, which fails by name
  when it is missing;
- `ctx.optionalSecret(name)`, the same, or nothing;
- `ctx.output(app, stage, key)`, a plain value another app published (see
  [Reading another app's outputs](#reading-another-apps-outputs)).

What `run` returns are the stage's outputs: names and addresses. An output that
holds a stored secret is refused.
A stored value that is only a setting, such as an account id, a project name or a
hostname, can be named in `plain: ["accountId"]` on the app; the output check skips just
those names, so addresses built from them may be returned.

## Your own Terraform

An app that already has a Terraform folder keeps it. Give `terraform` instead of `run`, and the same commands plan,
deploy, check and remove each stage with it:

```ts
export default orchestrator.app({
  name: "shop",
  stages: { staging: {}, production: {} },
  secrets: { databasePassword: { generate: "random-base64url-32" } },
  terraform: (ctx) => ({
    dir: "infra", // the folder, from the repository's root
    workspace: ctx.stage,
    variables: { database_password: ctx.secret("databasePassword") },
  }),
});
```

Nothing in the folder is written for HQ. Its state stays in its own backend, and HQ runs the program the folder is
for, `terraform` or `tofu`, at the version it pins. A complete example is `examples/infra/terraform`.

### Telling the stages apart

Use whatever your folder uses already. The function returns what one stage needs:

| Your Terraform has           | Return                                                       |
| ---------------------------- | ------------------------------------------------------------ |
| a folder for each stage      | `dir: "infra/" + ctx.stage`                                  |
| one folder, a backend each   | `dir: "infra", backendConfig: [ctx.stage + ".s3.tfbackend"]` |
| one folder, a workspace each | `dir: "infra", workspace: ctx.stage` (made when missing)     |
| a variable file for each     | any of these, with `varFiles: [ctx.stage + ".tfvars"]`       |

Two stages that would open the same state are refused when the file is read, before anything runs, because each would
plan to undo the other. Give `production` a folder or a backend of its own when it has its own cloud account.

A large system is better as several apps than as one big state: a config file for each folder (`--config
network.config.ts`), with [`dependsOn`](#reading-another-apps-outputs) for the values one reads from another. Each then
plans in seconds and is deployed on its own.

### What each command does

- `hq infra diff` runs `terraform plan`, shows it, checks it against [the policy](#what-a-deploy-may-delete) and prints its
  digest.
- `hq infra deploy` plans, checks, and applies that saved plan. With `--approve <digest>` it applies only the plan you
  [reviewed](#apply-what-was-reviewed).
- `hq infra drift` reports what changed outside Terraform and what a deploy would do about it. Where Terraform says "No changes",
  there is no drift. It writes nothing, not even the state.
- `hq infra remove` runs `terraform plan -destroy`, applies it, checks that the state is empty and deletes the stage's workspace. A
  resource with `prevent_destroy` stops it: take that out first. So does a bucket that is not empty, unless the folder
  sets `force_destroy`.
- `hq infra unlock` clears the lock a killed run left behind.

To take over a resource that exists already, write an `import` block in the folder.

### Signing in to the cloud

Terraform sees `PATH`, `HOME` and the few names a program needs, and otherwise only what you name:

- `identity` is for a workflow, with no key stored anywhere. HQ asks the runner for the run's own token for
  `audience`, writes it to a private file and names that file in `variable`. Your cloud trusts the repository and gives a
  short-lived sign-in. The [rendered workflows](standard.md#the-pipeline) need `idToken: true`.
- `env` takes stored values, for a provider that knows only keys: `env: { CLOUDFLARE_API_TOKEN: ctx.secret("apiToken") }`.
- `passEnv` hands on a sign-in that is already there, such as `AWS_PROFILE` on your own machine.

```ts
identity: { audience: "sts.amazonaws.com", variable: "AWS_WEB_IDENTITY_TOKEN_FILE" },
env: { AWS_ROLE_ARN: "arn:aws:iam::123456789012:role/shop-" + ctx.stage },
passEnv: ["AWS_PROFILE"],
```

### Outputs

The folder's outputs are the stage's outputs, and other apps can read them. An output marked `sensitive` is left out.
Name the ones your app needs in `appEnv`, and `hq infra deploy --env-out .env` writes them to a private file:

```ts
appEnv: { DATABASE_URL: "database_url" },
```

A pod can read the same outputs as [secrets of its host](hosts.md#outputs-as-secrets).

### What a deploy may delete

The policy is the one for every stage ([Running it](#running-it)): nothing is deleted on a protected stage, and
databases, buckets, disks, stored secrets and DNS records are deleted on no stage, unless you name the resource by its
address: `--allow-destroy 'aws_db_instance.main'`. HQ knows these kinds by the providers' own type names.

Some resources are replaced by design at each release. List their types or addresses in `replaceable`:

```ts
replaceable: ["aws_ecs_task_definition"],
```

That covers a replacement, never a delete. Of the host owner's `policy:` block, `protectedKinds` and `maxStages` hold for a
Terraform folder too. `allowedRegions` and `requiredLabels` read HQ's own components only.

### In a workflow

The [rendered workflows](#running-it-from-a-workflow) install the program at the version the folder pins
(`.terraform-version`, `.opentofu-version` or an exact `required_version`) and stop when it pins none. The state has to be in
a remote backend there, because a runner is thrown away after the run.

## Previews

A pull request can have an environment of its own. Declare the pattern once, next to
`stages`:

```ts
export default orchestrator.app({
  name: "acme",
  stages: { staging: {}, production: {} },
  preview: { pattern: "pr-{number}", ttl: "7d" },
  run(ctx) {
    if (ctx.preview) {
      // smaller, cheaper, disposable
    }
    // …
  },
});
```

Any stage name the pattern makes (`pr-12`) is a preview. It is not listed in `stages`; there is
one per pull request. A preview:

- is never protected, and holds nothing that outlives it: every resource in it is removed with
  it, whatever a component says about keeping its data, so a bucket or a database made for a
  pull request goes with the pull request;
- cannot be named like `production` or like any protected stage, and no listed stage may
  match the pattern. The check names its rule (`preview-protected`, `preview-collision`,
  `preview-pattern`, `preview-ttl`) and stops the run before anything is planned;
- is removed with `hq infra remove --stage pr-12`, with no typed confirmation. Any
  other stage needs [the typed confirmation](#removing-a-stage).

`ttl` (hours or days, at most `30d`, default `7d`) states how long a preview is meant to live.
Closing the pull request removes it; the lifetime is what removes a preview whose pull request
closed without anything noticing.
`hq infra stage --config <file> --stage <name>` prints what a name is (a listed stage or
a preview, and whether it is protected) without opening any state. `--pull-request 12` in place of `--stage` asks for
that pull request's preview.

The [release pipeline](release-pipeline.md) deploys a preview when you dispatch it for a stage
such as `pr-12` and removes it when you dispatch the removal; a pull request itself never starts
it (see [No pull request run holds the token](#no-pull-request-run-holds-the-token)). A preview that is
not removed expires with its `ttl`.

### Preview expiry

```bash
hq infra previews --config orchestrator.config.ts            # list, with each age against the ttl
hq infra previews --config orchestrator.config.ts --expired  # only the ones past it
hq infra previews --config orchestrator.config.ts --remove --yes
```

It lists the app's stages in the state bucket and keeps only those the preview pattern makes.
Each shows how long ago it was last written (its state or its published outputs, whichever is
newer) against the `ttl`; one past it is `EXPIRED`. `--remove --yes` removes the expired ones,
one at a time, through the same path as `hq infra remove`: the preview's resources, then
its published outputs. `--remove` without `--yes` removes nothing. A stage the pattern does not
make (a listed stage, a protected one, a name nobody declared) is never listed as removable and
is never touched; it is only named as left alone. One stage failing does not stop the others, and
the exit status is `1` when any failed. `--json` prints the report. The token and the state
account are the same as for any `infra` verb.

To run it on a schedule, turn on the `previews` value of the repository's standard
([The pipeline](standard.md#the-pipeline)): `standard sync --write` renders `previews.yml`, which
runs the engine's `previews` action from the checkout at the pinned commit. It starts by hand
from the default branch, and on the cron of `previewsCron` when you set one. `previewsRemove`
is `false` unless you turn it on, so the first runs only list:

```ts
standard: {
  profile: "repo",
  values: {
    engineRef: "<40-character commit>",
    previews: true,
    previewsCron: "17 4 * * *",
    previewsRemove: true,
  },
},
```

## Hostnames

`orchestrator.hostnames(zone, stage, rules)` gives each stage its own names. The
production stage owns the apex and plain subdomains (`api.acme.example`); every
other stage is flat-dash, so one certificate and one record per name is enough
(`api-next.acme.example`). `rules.labels` renames a stage's label.

## Components

| Component                      | What it makes                                                                                   |
| ------------------------------ | ----------------------------------------------------------------------------------------------- |
| `orchestrator.StaticSite`      | A static site, its custom domains and, when asked, their records. Kept when the stack drops it. |
| `orchestrator.Bucket`          | An object bucket. Protected unless you say otherwise.                                           |
| `orchestrator.DnsRecord`       | One record, tagged as managed here, replaced delete-first.                                      |
| `orchestrator.GeneratedSecret` | A secret the stack mints and keeps (a signing key). Never an output.                            |
| `orchestrator.Server`          | A server behind a locked-down firewall, with its login key. Its one output is `ip`.             |
| `orchestrator.Hyperdrive`      | A pooled connection from the edge to a database. Outputs `id` and `name`, never the password.   |
| `orchestrator.SecretsStore`    | A store holding one key for edge workers. Outputs `storeId` and `secretName`, never the value.  |
| `orchestrator.Postgres`        | A serverless database with its first database and role. Protected unless you say otherwise.     |
| `orchestrator.Worker`          | An edge worker: its script, bindings, durable-object history, routes and domains.               |

### Server

```ts
const origin = new orchestrator.Server("origin", {
  sshPublicKey: ctx.secret("originPublicKey"),
  cloudflareRanges: edgeRanges, // the edge network's published IPv4 and IPv6 ranges
  serverType: "cx22",
  location: "hel1",
  userData: bootScript,
  protect: ctx.protect,
});
return { ip: origin.ip };
```

One machine and the firewall in front of it. The firewall lets in ping, and web
traffic (ports 80 and 443) only from the address ranges you pass as
`cloudflareRanges`, so the machine cannot be reached around the edge. Nothing
else is open, port 22 included: reach the machine over a private network, or set
`ssh: true` to open 22 to everyone. An empty list of ranges is an error, because
it would close the machine to everyone.

The image defaults to `ubuntu-24.04`. `userData` is the first-boot script;
changing it replaces the machine, so a stage that must keep its server leaves it
alone. The machine is protected unless you pass `protect: false`; pass
`ctx.protect` to follow the stage. Its names derive from the component's name
(`origin-ssh-key`, `origin-firewall`, `origin-server`), so renaming the component
replaces them. Give the login key as the public half only; the private key stays
with whoever runs the deploy.

### Hyperdrive

```ts
new orchestrator.Hyperdrive("db", {
  accountId: ctx.secret("accountId"),
  origin: {
    host: "db.acme.example",
    database: "app",
    user: "app",
    password: dbPassword.value,
  },
  protect: ctx.protect,
});
```

A pooled, nearby connection from edge workers to a relational database. Query
caching is off unless you pass `caching: { disabled: false, maxAge: 60 }`. The
password may be a plain value or the output of another component, such as a
`GeneratedSecret`; it is stored as a secret and is never an output. The
component's outputs are `id`, which a worker's binding uses, and `name`.

### SecretsStore

```ts
const kms = new orchestrator.SecretsStore("kms", {
  accountId: ctx.secret("accountId"),
  secretName: "KMS_MASTER_KEY",
  value: ctx.secret("kmsMasterKey"),
  protect: ctx.protect,
});
return { kmsStore: kms.storeId };
```

A store holding one secret: the key that wraps your other secrets, readable by
edge workers (`scopes` defaults to `["workers"]`). The value may be a plain value
or another component's secret output, is stored as a secret, and is never an
output; `storeId` and `secretName` are. Both the store and the key are protected
unless you pass `protect: false`, because losing the key loses everything it
wraps.

An account may hold only one store. When another stack already owns it, pass
`existingStoreId` and this component creates only the key inside that store, and can
never delete the store itself.

### Worker

```ts
const api = new orchestrator.Worker("api", {
  accountId: ctx.secret("accountId"),
  scriptName: "acme-api",
  module: "dist/api.mjs", // your build's output; the component uploads it as it is
  compatibilityDate: "2025-01-01",
  compatibilityFlags: ["nodejs_compat"],
  bindings: {
    vars: { APP_ENV: ctx.stage },
    secrets: { SESSION_KEY: ctx.secret("sessionKey") },
    secretsStore: {
      KMS: { storeId: kms.storeId, secretName: "KMS_MASTER_KEY" },
    },
    r2: { UPLOADS: uploads.name },
    hyperdrive: { DB: db.id },
    kv: { CACHE: "namespace-id" },
    services: { BILLING: "acme-billing" },
    durableObjects: { ROOMS: "Room" },
  },
  durableObjects: {
    adoptedTag: "v2", // the tag the live script already reports; omit on a first deploy
    migrations: [
      { tag: "v1", newSqliteClasses: ["Room"] },
      { tag: "v2", newClasses: ["Lobby"] },
      { tag: "v3", renamedClasses: [{ from: "Lobby", to: "Hall" }] },
    ],
  },
  routes: [{ zoneId, pattern: "api.acme.example/*" }],
  domains: [{ zoneId, hostname: "api.acme.example" }],
});
return { api: api.scriptName };
```

An edge worker. You build the script yourself (any bundler); `module` is the path of
the finished file, which must exist when `hq infra` runs, and it is uploaded
unchanged: a rebuilt file with different bytes is the only thing that redeploys the
code. `scriptName` is the name on your account; never change it after the first
deploy.

Bindings are grouped by kind, each as `binding name: what it points at`. `vars` are
plain text; `secrets` take a stored value (`ctx.secret(...)`) and are sent as secrets,
never shown in a plan and never an output. `secretsStore` binds a secret that lives in
a store (see `SecretsStore`) so the worker reads it without the value ever passing
through your stack. `r2`, `hyperdrive`, `kv` and `services` bind a bucket, a pooled
database connection, a key-value namespace and another worker. `durableObjects` binds a
class this worker exports (it must appear in the migration list), or
`{ className, scriptName }` for another worker's. A name used twice is an error.

**Durable objects keep their data in the account, so their history is a list you
maintain.** Each migration has a `tag` and says what it did (`newClasses`,
`newSqliteClasses`, `deletedClasses`, `renamedClasses`); add one to the end whenever
the exported classes change, and never edit or reorder the ones already there. On a
first deploy every step runs. For a worker that already exists, set `adoptedTag` to
the tag it reports now: only the steps after it run, and an `adoptedTag` that is not in
your list is an error naming the list. When the two agree, no migration is sent at all.

A worker with durable objects is protected unless you pass `protect: false`, and a
deploy that would delete or replace it is refused on every stage unless you name it
(the same decision as for a bucket). A worker without them is an ordinary resource.
Routes and domains point at the script; give `domains` for a hostname the worker owns
outright and `routes` for a path pattern on an existing zone.

### Database

```ts
const db = new orchestrator.Postgres("db", {
  apiKey: ctx.secret("databaseApiKey"),
  project: `acme-${ctx.stage}`,
  region: "aws-eu-central-1",
});
```

One project with its first database and role, protected by default. `db.host`,
`db.pooledHost`, `db.database` and `db.user` are plain; `db.password` and `db.uri` are
secret and cannot be returned from `run` (an output that holds a stored secret is
refused). The role's password exists only when the project is created, so a stage that
needs a database is created, not adopted: recreate it rather than import it. Region,
version, database and role cannot change in place; sizes and the name can.

### Mail

`MailService` runs one mail service for many apps and `MailClient` registers one
app with it from that app's own file: forms, outbound mail and inbound mail. The
whole page: [Mail](mail.md).

## Handing the application its environment

A stage often has values only the stack knows (a database address and password, a
generated key). Return them under the reserved key `__env`, a flat record of
environment names to strings:

```ts
return {
  site: host(),
  __env: { DATABASE_URL: db.uri, SESSION_SECRET: session.value },
};
```

`hq infra deploy --env-out .env` writes them to that file (mode 0600) after
registering every value so CI logs hide it. `--env-format docker` writes the lines verbatim for `docker run --env-file`, which does not unquote. They are never printed and never part of
the stage's plain outputs: the program writes them to a private file while it runs, and the
command fails if it wrote none. A value holding a newline is refused: store it base64-encoded.

## Reading another app's outputs

A repository sometimes needs an address or an id that another repository's stage
creates: the API's public URL, a project id. Instead of copying it into your own
file, declare the edge and read it:

```ts
export default orchestrator.app({
  name: "web",
  stages: { staging: {}, production: {} },
  dependsOn: [{ app: "api", stage: "production", key: "publicUrl" }],
  run(ctx) {
    const api = ctx.output("api", "production", "publicUrl");
    return { api };
  },
});
```

Every deploy publishes the stage's plain outputs (the object `run` returned, without
the reserved `__env`) next to its state, and `ctx.output(app, stage, key)` reads one of
them. The rules:

- **Declared up front.** Each edge is a `dependsOn` entry, so the engine reads the
  values before the stage runs, and who depends on whom can be read from the files alone.
  `ctx.output` for an edge you did not declare fails and shows the line to add. An
  app cannot depend on its own outputs.
- **Read-only, plain values.** You get a string, a number or a boolean (handed over as
  a string). An output that holds a value the other app stored as a secret is refused
  when it is published, and so is an output named like a stored secret: a secret is
  never readable from another app.
- **The same state account only.** One account is one trust domain (see
  [the account is the trust boundary](#the-account-is-the-trust-boundary)). An edge
  that names another account with `accountId`, or an object written into another
  account, is refused with the rule's name, `same-state-account`.
- **A missing value fails the run, by name.** If the other app has not deployed that
  stage, or does not return that key, the run stops before anything is built and says
  which app reads which key of which app and stage, and what to deploy first.
- **Removal cleans up.** Removing a stage deletes what it published. A removal still
  goes ahead when an edge cannot be read, because the other app may be gone.

Deploy the app that publishes before the app that reads it. A diff of the reading app
fails the same way until the other app has deployed once.

## Running it

```bash
hq infra secrets set accountId --config orchestrator.config.ts --stage staging
hq infra diff   --config orchestrator.config.ts --stage staging
hq infra deploy --config orchestrator.config.ts --stage staging
```

`secrets set` reads the value on standard input. Add `--if-absent` to leave a value that is
already stored alone, so a script that fills in a missing value can run again safely.

A value every stage should start from (a shared account id, one provider key) is stored once with
`--all-stages`:

```bash
hq infra secrets set sharedKey --all-stages --config orchestrator.config.ts --stage staging
```

Every stage of the app reads it until that stage stores a value of its own with the same name;
the stage's value always wins. `--if-absent` with `--all-stages` looks only at the shared value.
`--stage` still names the stage the command opens; an all-stages value is not specific to it.

A later step of a workflow sometimes needs one stored value for another tool, or the stage's
addresses. `hq infra secrets get <NAME> --out <file>` writes that one value to a file
(mode 0600, masked in CI logs, never printed), and `hq infra deploy --outputs-out <file>`
writes the stage's plain outputs as JSON; a deploy with nothing to change is a safe way to read them.

## Apply what was reviewed

`infra deploy` plans again when it runs, so the plan it applies can differ from the one a person
read in `infra diff`. To apply exactly what was reviewed, run the diff, read the steps, and pass
the digest it printed on its last line to the deploy:

```bash
hq infra diff   --config orchestrator.config.ts --stage production
# ...
# plan digest: 3f9a1c20b7d4e862
hq infra deploy --config orchestrator.config.ts --stage production --approve 3f9a1c20b7d4e862
```

If the plan is not the one with that digest (a step was added, removed or reordered, or an
update now changes a different property), the deploy prints the old and the new digest, applies
nothing and exits `1`. Run the diff again and review it. Without `--approve` a deploy behaves as
before.

The digest covers the stage, the app and, for every step in order, its operation, its resource
type, its name and the names of the properties it changes. It never covers a value: a changed
secret or setting that leaves the steps alone does not change it, and the digest reveals no value. In a workflow it is the input
`plan_digest`, of the rendered `deploy.yml` and of `infra-deploy` in `orchestrator-deploy.yml`.

## Declaring the secrets

A repository that reads secrets lists them in the `secrets` block of `orchestrator.app`, so a missing
one is found before anything is planned and not half way through a deploy:

```ts
secrets: {
  sessionKey: { generate: "random-hex-32" },
  zoneId: { description: "The DNS zone's id" },
},
```

```bash
hq infra secrets check  --config orchestrator.config.ts --stage staging
hq infra secrets ensure --config orchestrator.config.ts --stage staging --values-file secrets.env
```

`check` prints the required names the stage lacks (names only, never a value) and exits 1 if there
are any. `ensure` stores what it can: a value from the values file (`NAME=value` lines, a file only
its owner can read), else one generated on the runner when the declaration says `generate`. A name
the stage already holds is kept, so it is safe to run again. `diff` and `deploy` run the same check
first and stop with every missing name and the exact `hq infra secrets set NAME …` line for
each. Every key of the block is in the [configuration reference](configuration.md#the-secrets-block);
`hq doctor` warns when the block and what the environments read disagree.

`diff` prints every step and any policy violation, and never applies.
`deploy` applies only a diff that passes the policy:

- a data resource (bucket, database, cache, site) is never deleted or replaced
  unless you name it with `--allow-destroy`;
- a DNS record is never deleted or replaced silently;
- on a protected stage, nothing is deleted at all.

The host owner can add rules of their own in the `policy:` block of the fleet
file ([Fleet](fleet.md)): the regions a resource may be created in, the labels a
server must carry, kinds of resource that are never deleted on any stage, and
how many stages a repository may declare. Pass the file with
`--policy .hq/factory.yml`; every refusal names its rule (`region`, `label`,
`protected-kind` or `stage-count`). A protected kind is not lifted by
`--allow-destroy`, because the person running the command is not the host owner.

## Removing a stage

`hq infra remove` deletes everything the stage created: servers, databases, buckets, sites, Workers, DNS records and
their data, with no backup. Run it without the confirmation first. It lists what it would delete and changes nothing:

```bash
hq infra remove --config orchestrator.config.ts --stage staging
hq infra remove --config orchestrator.config.ts --stage staging --confirm "remove staging"
```

Or start the `Infrastructure` workflow (`infra.yml`) with the action `remove`, the stage, and `remove <stage>` in
`confirm`. A preview needs no confirmation.

- **Protected stages go too.** `production` is removed the same way, with `remove production` typed out. The marks that
  protect or keep its resources are lifted first, so nothing stays behind and keeps costing. The program is not deployed for
  this, so a stage whose deploy is broken can still be removed.
- **Something already deleted by hand is no problem.** The command first compares the state with what is really there, and
  drops what is gone.
- **A domain's mail records stay.** They can only be deleted by turning received mail off for the whole DNS zone, which
  would stop another stage's mail too. The command keeps those records and names the domain; take it out in the
  provider's dashboard.
- **Buckets and sites are emptied first**, because a provider refuses to delete one that is full. The state token needs
  access to them; without it the run warns, and stops at a bucket or site it cannot delete.
- **It checks at the end.** If the stage's state still holds a resource, the command fails and names it. Run it again to
  continue from there.
- **Stored secrets are kept** unless you add `--with-secrets` (`delete_secrets` in the workflow). Values shared by every
  stage (`--all-stages`) always stay.
- **The host owner's `protectedKinds` still hold** when you pass `--policy .hq/factory.yml`: the removal is refused and
  nothing is deleted.

Then take the stage out of `stages` in the config, or the next release creates it again. The command only knows what the
stage's state records: something made by hand, or dropped from the config earlier and kept, has to be deleted at the
provider.

## Declaring replicas

[Replicas](replicas.md) is the page about publishing a copy of your repository on each release: the manifest, the
GitHub App, the gate and the loop guard. This section is the reference for the block.

A repository that publishes its release to other repositories lists them in the `replicas` block of
`orchestrator.app`, beside `standard` and `static`. Each entry is one target: one repository, one export manifest and one mode.

```ts
replicas: [
  {
    name: "hq", // the job name and the folder replicas/hq/ of its templates
    repository: "acme/hq", // owner/name of the target
    manifest: "replicas/hq.json", // a path inside this repository
    mode: "push", // push: main and the tag; branch: upgrade/<tag> only
    ownerName: "Acme", // optional: the display name the copy's title carries
    values: { siteDomain: "docs.example.org" }, // optional: declared deployment values of the target
  },
],
```

`values` accepts five keys, and no other: `siteDomain` (a host name) and `pagesProject` (a Pages project name) for the
landing page, `appDomain` and `appPagesProject` for the web app, and `stateAccountId` (the 32-character account id that
holds the copy's state). They are owner-specific data of the target, rendered into the copy's own files when it is
exported. Each pair is whole or absent, `stateAccountId` goes with at least one pair and is refused alone, the two
domains differ and so do the two projects, a domain is at most 52 characters and a project at most 56. Declared, the
copy's templates keep the sections these values open (the landing page's, the app's, or both, with the project, domain
and state account in the copy's `orchestrator.config.ts`) and the files that only a declaring copy carries are written
(its release and infrastructure workflows); not declared, the copy declares no deployment, deploys nothing and
publishes no app. The app is built by `scripts/build-app.sh` and published to its own Pages project on the release,
after the copy's own CI; set the project's `API_ORIGIN` variable to your gateway once the project exists
(step 4 of the [Quickstart](quickstart.md)).

`manifest` is the export manifest of that copy: the file that says which of its files go into the copy, which stay,
and which are replaced.

### A copy that publishes copies

The copy you publish carries a starter manifest, `replicas/example.json`, so that it can publish copies of its own with
one block. It is data you edit. `export` is everything and `exclude` carves out what belongs to you alone:
`orchestrator.config.ts` and the three workflows rendered from it (`deploy.yml`, `infra.yml` and `replicas.yml`; each
owner renders their own with `hq standard sync --write`, and the other workflows go with the copy), the marker
the export writes, the changelog (replaced by its header, which the publisher fills in one section per release) and the
`replicas` folder (the starter reaches the next copy through `add`). `optional` names the entries a tree may have no file
for, such as `deploy.yml` in a copy that does not deploy; any other entry that matches no tracked file stops the export.
Add your own files to `exclude` as you create them (`.hq/`, `.devcontainer/`, anything that names your
accounts), and remove an entry when its file goes. A file of yours that names your accounts and is not excluded is
refused by the leak gate, not shipped.

The copy declares no replica until you write one:

```ts
replicas: [
  { name: "example", repository: "owner/name", manifest: "replicas/example.json", mode: "push" },
],
```

then `hq standard sync --write`. A copy of your copy names neither you nor the repository your copy came
from, in a file, a commit or the release notes; the notes keep the public scopes only. A replica is never published
to its own source: the release refuses a target that is the repository it runs in, and a target that already holds
the tag as anything but a release this copy published. Publishing a tag the target already holds as a release changes
nothing.

A release tag pushed to the repository starts `replicas.yml` by itself. A repository whose release workflow verifies the
release first, or creates its tags with the workflow's own token (a tag made that way starts no workflow), sets
`standard.values.replicasOnTag: false`: the file then has no tag trigger and that workflow dispatches it with the tag
(`gh workflow run replicas.yml -f tag=<tag>`; a dispatch made with the workflow's own token does start a run).

The config is refused when it loads if a name is not lowercase letters, digits and dashes, a repository is not
`owner/name`, a mode is not `push` or `branch`, a manifest path is absolute or leaves the repository, a value key is not
declared, or two entries share a name or a repository. `hq doctor --dir` adds the checks that need the checkout: an entry
that names this repository itself, and a manifest that is not a file inside it, are `SKEW`.

For each replica `hq doctor --dir` reports the target and mode, the last release tag the target holds (read from its
`.replica/source.json` only when a checkout of the target sits beside this repository, otherwise it says it did not
read it), and whether the GitHub App that publishes to it is stored. The last line needs the stage's stored names, so
it is read with `hq doctor --dir . --stage <stage>` (and `REPLICATOR_STATE_TOKEN`); without `--stage` it says the
App values were not checked. The App's id and private key are the stored values `replicatorAppId` and
`replicatorAppPrivateKey`. Only names are read, never a value.

## Finding drift

A resource someone changed by hand is invisible to a diff, which compares the
program with what the last deploy recorded. `drift` asks the cloud first:

```bash
hq infra drift --config orchestrator.config.ts --stage production \
  --policy .hq/factory.yml --summary-out drift.md
```

It refreshes the stage's recorded state from what is actually there, then
compares in two ways, and **never applies anything to the cloud**:

- **changed outside**: a resource whose recorded properties moved since the
  last run, or that is gone. Only the property names are printed, never a value;
- **deploy would**: every step a deploy would now take against the refreshed
  state. A change you committed but have not deployed shows here too, which is why
  it is a separate list.

The exit status is `0` when the stage matches its program, `2` when there is
drift, and `1` when the run itself failed, so a scheduled job can tell a finding
from a failure. `--summary-out` writes a short Markdown table for the job
summary. Refreshing writes the cloud's truth into the stage's recorded state
(that is what a refresh is); the second list keeps reporting the difference
until a deploy puts it right or the program is changed to match. A deploy of
the stage is the fix.

### Drift on a schedule

The `drift` value of the repository's standard ([The pipeline](standard.md#the-pipeline)) renders
`drift.yml`, which runs the engine's `drift` action on the cron of `driftCron` (weekly by default) and by
hand, for the stages in `driftStages` (`staging,production`). It checks each one even if an earlier one
drifted, writes every stage's table to the job summary and keeps them as the artifact `orchestrator-drift`.
It **fails the job** when a stage drifted or a check could not run, so the run is red where you look; it opens
and updates no issue, because what to do about drift is your repository's decision. Its one
secret is `REPLICATOR_STATE_TOKEN`.

Each kept summary is named `<owner>__<repo>__<stage>.md` and ends with the time it was
checked. `hq fleet status --drift-dir <directory of those files>` then shows, beside
each repository of the fleet, the last result per stage (`drift: production DRIFT, staging clean`).
It only reads the directory; how the files get there (downloaded artifacts, a results branch) is
yours.

## Running it from a workflow

A repository does not have to run these commands by hand. A repository that follows the
[standard](standard.md#the-pipeline) and sets `deploy: true` renders `infra.yml`: a workflow you start by
hand from the default branch that runs one command against `orchestrator.config.ts` in your checkout,
for one stage, with your own credentials. It never touches a host, a pod or a fleet file.

| Action   | What it does                                                                       |
| -------- | ---------------------------------------------------------------------------------- |
| `diff`   | Prints every step and any policy violation. Never applies.                         |
| `remove` | Deletes [everything the stage created](#removing-a-stage). Needs `remove <stage>`. |
| `unlock` | Clears a stage's stuck state lock. Needs `unlock <stage>`.                         |

Applying a stage is the release: `deploy.yml` on a push to the production branch, or on its timer ([release
pipeline](release-pipeline.md)). The inputs `infra.yml` reads:

| Input            | Meaning                                                                                                                                                                                   |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `stage`          | Required. The stage to act on: letters, digits, `-` and `_`.                                                                                                                              |
| `delete_secrets` | `remove` only: delete the stage's stored secrets too.                                                                                                                                     |
| `confirm`        | `remove` of a stage that is not a preview, and `unlock`: the exact text `remove <stage>` or `unlock <stage>`, for example `remove staging`. Anything else stops the run before it starts. |

The environment file is `orchestrator.config.ts`, and the account that holds the state is the `stateAccount` value,
only when the config does not name it (`state.accountId`); it is an identifier, not a secret.

A run that is cancelled or lost can leave the stage's state lock behind, and every
later command then fails on it. The failure says whether the lock is held or stale
(older than the longest a run may take, 90 minutes) and prints the exact command
that clears it. The `unlock` action runs that command for the stage; it waits its turn
behind any run of the same stage, so it never clears a lock a live run of this
repository is using.

A value that does not belong to the chosen action is refused rather than ignored,
so a stray `confirm` on a diff cannot look like it did something.

The credential that opens the state is `REPLICATOR_STATE_TOKEN`, passed as a
secret of that name. It reaches the command as an environment variable and never
as an argument. A token that reads a private engine checkout can be passed as
the optional `FACTORY_GITHUB_TOKEN` secret, or `hostApp` names a stored GitHub App to mint a
read-only one from.

Runs for one repository and stage queue behind each other (`infra:<repository>:<stage>`)
and are never cancelled half way. The run summary names the repository, the
environment file, the stage and the action, and never a value.

The workflow does not hand you the application's environment file: that file holds
secrets, so it is never uploaded as a build artifact. If your own job needs it, run
`hq infra deploy --env-out <file>` there, in a job of yours that checks out
the engine at the same pinned reference.

To release a whole repository (the stage, the static sites, your own commands and a smoke
check) in one call, see the [release pipeline](release-pipeline.md).

### No pull request run holds the token

A plan or a deploy needs the state token, and the token opens every secret stored in the
account. It also runs the repository's own `orchestrator.config.ts`, so whoever changes that
file changes the code that runs with the secrets. A pull request can change it. So the
rendered workflows that hold the token have no `pull_request` trigger, and their actions refuse a
`pull_request` or `pull_request_target` event before anything runs: a plan or a deploy starts by
hand (or from a push to the default branch) and runs only from the default branch.

The engine cannot plan against a stand-in store today: the plan needs the real state and
the real stored secrets, so there is no credential-free plan to run on a pull request. A
pull request is checked with what needs no credential: the repository's own build and tests
(the `ci.yml` the standard renders in your repository, [the pipeline](standard.md#the-pipeline)).

Two things the workflow cannot decide for you. A dispatch runs the workflow file of the
branch it is started on, and a pull request from the same repository runs its own copy of the files, so anyone who may
push a workflow file may read a repository secret. The rendered workflows do not stop that on their own: set
`standard.values.environment` to the name of a GitHub environment, keep `REPLICATOR_STATE_TOKEN` as that
environment's secret, limit the environment to the default branch, protect that branch and keep write access small
([The release pipeline](release-pipeline.md#pull-requests)). Without an `environment`, the token is a repository
secret and write access to the repository is access to every stored secret. And a token is scoped to one account, so
keep the secrets of a team that must not read another's in its own account.

The engine's actions also check what they are given before they use it: the pin of the engine
(`engineRef`) is one 40-character commit, checked when the files are rendered (never a branch or a
tag), the repository the engine comes from is named (never left to fall back to your own), account
ids are 32 hexadecimal characters, and the static settings are single plain lines.

## Where the state lives

Each stage keeps its state, and the secrets you store for it, in a bucket in
your own cloud account. The runner needs one credential, `REPLICATOR_STATE_TOKEN`,
to open it. Nothing leaves your account.

### The account is the trust boundary

The bucket has one fixed name per account, and the token that opens it opens every app's and
every stage's secrets in that account. So isolation between teams is by account, not by repository:
give each trust domain (an organisation, a team that must not read another's secrets) its own
account and its own token. A repository says which account holds its state with `state.accountId`,
and the runner says which account its token belongs to with `ORCHESTRATOR_STATE_ACCOUNT` (the
workflow sets it beside the token). When the two differ, every `infra` verb refuses before it opens
anything, naming both accounts:

```
acme-api: state.accountId is 5ddc…, but this runner's token belongs to account 1111…. A state
account is a trust boundary: one token opens every secret in it.
```

A config with no `state.accountId` uses the runner's account.

### State tokens

The boundary is the account that holds the bucket, so a token is scoped to one account, and a
repository's workflows hold only that account's token. There is no isolation between two apps
inside one account: they share a bucket, and a token that opens it opens both. Keep apps that
must not read each other's secrets in different accounts.

Give the token the least it needs, and nothing account-wide:

- storage: read and write on the **one** state bucket, and no other bucket;
- whatever the stages' own resources need, added deliberately and per resource kind (for
  example site hosting and DNS edit for a repository that publishes a site, edge-script edit for
  one that deploys workers), scoped to the account and, where the provider allows it, to the zone or
  project;
- never account-wide administrator, never a token that spans several accounts.

`hq infra token-check` asks whether the token in the environment is that token:

```bash
ORCHESTRATOR_STATE_ACCOUNT=<account id> hq infra token-check \
  --config orchestrator.config.ts --stage staging
```

It checks three things and exits `1` if any fails: the config and `ORCHESTRATOR_STATE_ACCOUNT`
name the same account; the token opens that account and **no other** (a token that opens two is
refused, and nothing is read with a token that does not open the declared one); and the token
can read the state bucket for this app. If the token is not allowed to list accounts, that is a
warning and the bucket read stands as the evidence: a token that reads this account's bucket
belongs to it. The report names account ids and never the token. It proves nothing about what
else the token may do; the list above is how you keep that small.

A config can also say which engines it was written for, `engine: ">=1.25.0 <2.0.0"`;
an engine outside the range refuses every `infra` command with the range named. Start a
repository with `hq init`, and check that its files agree with `hq doctor`
([Modular repositories](modular-repos.md)).
