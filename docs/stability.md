---
title: Stability
description: What stays the same from one release to the next, what may still change, and how a removal is announced.
---

# Stability

Releases are numbered `MAJOR.MINOR.PATCH`. A patch release fixes things. A minor release adds things and may
deprecate others. A major release is the only one that may break what this page calls stable. Every release,
and what is in it, is in [CHANGELOG.md](../CHANGELOG.md).

## Stable

Across every release of one major version these keep working as they are. A file that was valid against one
release is valid against every later one of the same major version, and anything new in them is optional.

- **The fleet file.** `.hq/factory.yml`, version 1: its keys, their meaning and their defaults
  ([Fleet](fleet.md)). Its schema is `schemas/factory-fleet.v1.json`.
- **The host spec.** `.hq/hosts/<name>.yml`: its keys, their meaning and their defaults ([Hosts](hosts.md)). Versions 3 and 4 changed its shape ([below](#breaking-changes-by-major-version)).
- **The command line.** Every `hq` verb in [the CLI page](cli.md), its flags and its exit codes, except the
  `hq replicator` verbs, which are [experimental](#experimental).
- **The standard-set format.** The shape of a set of rules and templates a repository's standard is read
  from, and the values a repository gives it ([Standard](standard.md)).

Stable covers the shape and the meaning of the keys and verbs. It does not say that every provider behind
them has run on real infrastructure: [the table below](#where-each-part-has-run) says which have, and many
rows of it are covered by tests only. Those rows are the next ones to run live, and a key on the list below can
change in any minor release.

The base image your HQ builds also carries the tag `MAJOR`, which follows the highest release of the line your HQ
has built; the gateway image has the exact release tag only. Pin an exact tag or an image digest for a build that
must not move.

## Where each part has run

**Run live** means it has run on real accounts in the reference deployment. **Covered by tests** means the
test suite drives it against fakes (a faked cloud, a faked token service, rendered files) and its first run on
the real service is still to come. **Rehearsed** means a full run on a real Ubuntu 24.04 virtual machine over ssh, from
`init host` to `host down`, with stand-ins for what a person brings: a test certificate authority, a local DNS server and
a GitHub App key that belongs to no App. Where the record does not say which, the table claims the weakest one.

| Capability              | Provider or feature                                        | Status                                                                      |
| ----------------------- | ---------------------------------------------------------- | --------------------------------------------------------------------------- |
| Machine (`machine`)     | `hetzner`                                                  | run live                                                                    |
|                         | `aws`                                                      | covered by tests                                                            |
|                         | `existing` (a server you run, or this machine)             | rehearsed (a server over ssh), **experimental**                             |
|                         | `terraform` (a Terraform folder of yours holds the server) | run live                                                                    |
|                         | `exec` (a program of yours hands over the machine)         | covered by tests, **experimental**                                          |
| Runtime (`runtime`)     | `compose`                                                  | run live                                                                    |
|                         | `containerEngine: docker`                                  | run live                                                                    |
|                         | `containerEngine: podman` (this machine)                   | covered by tests, **experimental**                                          |
|                         | `in-place`                                                 | no profile runs it: refused                                                 |
| Transport (`transport`) | `ssh`                                                      | run live                                                                    |
|                         | `local` (the machine `hq` runs on)                         | covered by tests, **experimental**                                          |
| Ingress (`ingress`)     | `cloudflare-tunnel`                                        | run live                                                                    |
|                         | `direct`                                                   | rehearsed                                                                   |
|                         | `caddy-direct`                                             | covered by tests, **experimental**                                          |
|                         | `tailnet` (this machine's gateway on your tailnet)         | covered by tests, **experimental**                                          |
|                         | `none`                                                     | covered by tests                                                            |
| DNS (`dns`)             | `cloudflare`                                               | run live                                                                    |
|                         | `route53`, `manual`, `custom` (a module of your own)       | covered by tests                                                            |
| Access (`access`)       | `tailscale`                                                | run live                                                                    |
|                         | `none` (no network of the host's)                          | rehearsed                                                                   |
| Secrets (`secrets`)     | `orchestrator` (the store beside the state)                | run live                                                                    |
|                         | `factory-secrets`                                          | covered by tests                                                            |
|                         | `aws-secrets-manager`                                      | covered by tests, **experimental**                                          |
| State (`state`)         | `orchestrator`, `backend: r2`                              | run live                                                                    |
|                         | `orchestrator`, `backend: file`                            | covered by tests                                                            |
|                         | `orchestrator`, `backend: s3`, with or without `oidc`      | covered by tests, **experimental**                                          |
| Pods                    | a pod, its egress proxy and its hardening                  | run live                                                                    |
|                         | host admission (`pods`) and the bounded fleet sync         | run live                                                                    |
|                         | `pod.isolated`                                             | covered by tests, **experimental**                                          |
| Several hosts           | `hosts`, `place` and `gateway.remote`                      | covered by tests, **experimental**                                          |
| The gateway             | on a host, behind the host's proxy, brokering git tokens   | run live                                                                    |
|                         | sign-in, boards, `gateway.app.serve: host`                 | covered by tests; the services start and answer over https in the rehearsal |
| Repository environments | `cloudflare`, `hetzner` and `neon` stages                  | run live                                                                    |
|                         | host `resources`: `r2` buckets and `upstash` databases     | covered by tests                                                            |
|                         | a Terraform folder per stage (`terraform`)                 | run live                                                                    |
|                         | static-site publishing (`static`)                          | covered by tests                                                            |
|                         | the mail service (`MailService`, `MailClient`)             | covered by tests                                                            |
| One cloud account       | `machine: aws` with `dns: route53`                         | covered by tests                                                            |
| Images                  | `factory-base`, `factory-gateway`, built by your HQ        | covered by tests                                                            |
| Replicas                | the `replicas` block and the `hq replicator` verbs         | covered by tests, **experimental**                                          |

A row labelled **experimental** is on the list below. A label comes off with the live run that proves it, and
the other rows that are covered by tests are the next ones to run live.

## Experimental

These are not covered by the promise above. They have not been run on real infrastructure the way the rest
has, and they may change or be removed in any minor release. The list is:

- several hosts in one fleet, the `hosts` key and `place`;
- `gateway.remote`;
- `pod.isolated`;
- the S3 state backend (`state.backend: s3`, with or without `oidc`), and the
  `aws-secrets-manager` secrets provider;
- the `caddy-direct` ingress provider;
- the `tailnet` ingress provider: the gateway and the app of a host that is this machine, on your tailnet over
  HTTPS as one device of their own. The label comes off after a second device on a tailnet has signed in to the
  app and run `hq login --server` against it;
- the `existing` machine provider: a server you already run, or this machine. A server over ssh is rehearsed; the label
  stays until a person's own server has run with a real certificate authority and a real GitHub sign-in;
- `secrets.terraform`: outputs of a Terraform folder as secrets
- `hq devcontainer build`, and the other services of a dev-container file's Compose file
- the `exec` machine provider: a program of yours hands over the machine
  ([protocol](hosts.md#a-machine-a-program-hands-over));
- the `local` transport: a host that is the machine `hq` runs on. The engine's CI stands
  one up on a hosted runner with no gateway (`host images`, `host up` with an ephemeral state, a container, `host down`); the
  label stays until that run has passed and a host on a machine has moved to a server with its pods;
- `containerEngine: podman`: Podman, rootful or rootless, as the engine of a host that is this machine (it has run
  against a real rootful Podman 4.9, the renderer's pod up and down and the templates the scripts use, and has not run a
  whole host, a rootless one or the CI runner's);
- `replicas`: the `replicas` block of `orchestrator.config.ts`, the rendered `replicas.yml` and the
  `hq replicator` verbs ([Replicas](replicas.md)). The label comes off after a chain of three repositories has
  published in turn on real accounts.

Which parts have run live, and which are covered by tests so far, is [the table above](#where-each-part-has-run). An
item leaves this list when the live run that proves it has been made.

## Deprecation

Nothing stable is removed without warning. A feature that is going away is deprecated first: the release that
deprecates it keeps it working, says so in the changelog and in the output of the command that touches it, and
names what replaces it. At least one minor release carries that warning before the feature is removed, and
because removing a stable file key or verb breaks what this page promises, the removal is made in a new major
version.

An experimental feature has no such period. When it changes or goes, the changelog says so.

## Breaking changes by major version

A change to what this page calls stable is made only in a new major version, is refused with the new name in its
message (no alias is kept), and is listed here with the steps in [UPGRADING.md](../UPGRADING.md).

- **6.0.2, the host spec.** `gateway.boardTeams`, `gateway.identity`, `gateway.peers` and `gateway.boardPeers` are gone and
  refused. The person who makes a space chooses its team in the app, and a channel is shared with another HQ by a link.
  The base image's float is `factory-base:6`.
- **5.0.0, the host spec and the toolkit.** A host names the registry its images come from (`image.namespace`, with
  `image.signedBy`): the default that borrowed this repository's is gone. The files of the replicator and of the static-site
  toolkit end in `.ts`, and a static-site contract with an unknown key is refused. The base image's float is `factory-base:5`, and the
  scripts inside a pod no longer read what an image older than 4.0 wrote.
- **4.0.0, the host spec.** `state` holds its own settings (`backend`, `accountId`, `app`), and `terraform` names the
  Terraform folders that `machine` and `secrets` read.
- **3.0.0, the host spec.** `compute` is replaced by `machine`, `runtime` and `transport`; the profile `own-server`
  is `ssh`; `state.backend` is `file`, `s3`, `r2` or `ephemeral` (the old `local`, `aws` and
  `cloudflare` are refused); `machine.provider: custom` is `exec`; `access.provider: ssh-direct` is `none`. The
  command line loses `host up --ephemeral` (an `ephemeral` state backend with `host up --ttl` replaces it).
  In a dev-container file, `customizations.orchestrator.features` is refused: a tool is a Dev Container Feature
  under the file's own `features`, and a key written twice in one object is refused. A host also runs a registry
  image only when its signature checks, so the images a pin names must be published first.
