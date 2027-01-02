# Changelog

One section per release, newest first: the conventional commit subjects since the release before it.
What stays the same between releases, and how a removal is announced, is in
[docs/stability.md](docs/stability.md). To take a release into a copy you run, see
[UPGRADING.md](UPGRADING.md).

## v6.0.2 (2027-01-02)

- fix(orchestrator): a connector taken away stops at once
- docs(gateway): answers carry pages, a space is for one team
- feat(gateway)!: share one channel with another company by a link
- feat(client): make a channel read only, for announcements
- feat(gateway): allow your agent one more site for an hour
- feat(gateway): your agent starts with what the team knows
- feat(gateway): try a change at the app before you approve it

## v5.3.1 (2027-01-02)

- fix(gateway): Home stays the same in every space

## v5.3.0 (2027-01-02)

- feat(gateway): choose any agent and model in two or three taps

## v5.2.0 (2027-01-02)

- feat(gateway): reviews in plain words, checked by your own agent

## v5.1.0 (2027-01-02)

- feat(gateway): review together, split a goal into tasks

## v5.0.1 (2026-12-31)

- docs(orchestrator): the team recording shows a draft reply
- fix(orchestrator): images can have a namespace of their own

## v5.0.0 (2026-12-31)

- feat(orchestrator)!: 5.0.0 has one language and one way to test

## v4.2.2 (2026-12-31)

- docs(gateway): the gateway's source is TypeScript, by job

## v4.2.1 (2026-12-30)

- fix(gateway): sign-in works when a phone opens the link twice

## v4.2.0 (2026-12-30)

- feat(gateway): ask your agent for automations; approvals on Home
- fix(app): a sent review names its conversation

## v4.1.0 (2026-12-30)

- feat(gateway): questions wait for you; your agent drafts replies

## v4.0.2 (2026-12-30)

- feat(app): the logo stands by the name, and one file changes it

## v4.0.1 (2026-12-30)

- fix(orchestrator): a pod keeps its agents after a sync

## v4.0.0 (2026-12-30)

- feat(orchestrator): 4.0.0 runs the dev container files you have
- fix(orchestrator): a new container never closes the web ports
- fix(orchestrator): name a repository by its clone
- feat(orchestrator): your own Terraform for every stage
- feat(orchestrator): a host's server from your own Terraform

## v3.17.1 (2026-12-29)

- fix(orchestrator): a pod behind its proxy reaches the gateway

## v3.17.0 (2026-12-29)

- feat(gateway): a conversation can have its own copy of the code
- feat(orchestrator): every agent in the app; teammates can ask

## v3.16.0 (2026-12-29)

- fix(client): a phone's Home suggests, connectors or not
- feat(client): three places, and one list of what you asked

## v3.15.0 (2026-12-29)

- feat(gateway): suggest what to ask in an empty conversation

## v3.14.0 (2026-12-29)

- feat(gateway): suggest releases worth taking as board tasks
- fix(orchestrator): newer Traefik, cloudflared and Caddy

## v3.13.1 (2026-12-29)

- feat(gateway): a backup holds the connected accounts too
- feat(orchestrator): release on a timer with deployCron

## v3.13.0 (2026-12-29)

- feat(app): one Connectors list, and Home starts the work
- feat(host): name who manages the team's apps

## v3.12.0 (2026-12-28)

- feat(orchestrator): remove one secret, or one repo's pod storage
- feat(orchestrator)!: remove an environment and all it created

## v3.11.0 (2026-12-28)

- fix(fleet): a host's own tools server needs no grant line
- feat(integrations): team apps by clicks, not typed keys
- feat(app): manage connected apps in HQ, sign-in first
- feat(gateway): connect accounts and answer agents in HQ's app
- feat(gateway): connected apps and workflows on your own host
- docs(gateway): a neutral default look, light and dark
- feat(examples): every example runs the gateway image v3.10.0
- feat(app): a neutral default look, light and dark

## v3.9.0 (2026-12-26)

- feat(examples): every example runs the gateway image v3.9.0
- docs(fleet): a fresh HQ installs its packages by itself
- docs(gateway): a simpler web app, with alerts on a closed phone

## v3.7.1 (2026-12-25)

Maintenance and fixes.

## v3.7.0 (2026-12-25)

Maintenance and fixes.

## v3.6.3 (2026-12-25)

Maintenance and fixes.

## v3.6.2 (2026-12-24)

Maintenance and fixes.

## v3.6.1 (2026-12-24)

Maintenance and fixes.

## v3.6.0 (2026-12-24)

Maintenance and fixes.

## v3.5.0 (2026-12-23)

Maintenance and fixes.

## v3.4.1 (2026-12-22)

Maintenance and fixes.

## v3.4.0 (2026-12-22)

Maintenance and fixes.

## v3.3.0 (2026-12-21)

Maintenance and fixes.

## v3.2.0 (2026-12-21)

Maintenance and fixes.

## v3.1.0 (2026-12-21)

Maintenance and fixes.

## v3.0.0 (2026-12-19)

- fix(gateway): the relay names the TLS error and its code
- fix(gateway): a test file that never ends fails by name after 5 minutes
- test(gateway): a test server never inherits the machine's proxy
- refactor(gateway): a review's state and a schedule's life as machines
- refactor(host): the inbox's one-time key as a machine
- refactor(host): host up as one machine over its steps and applies
- refactor(host): gateway backup and restore as one machine
- refactor(container): checkpoint restore as states, not a closure
- refactor(container): name how a pod run ends and the stream phases
- refactor(host): host down and resources destroy as explicit machines
- refactor(container): one machine for the provision and sync read loop
- fix(docs): keep the merged docs inside the public-copy rules
- fix(host): host move refuses two hosts on one machine, drops handover
- feat(host): host move keeps the gateway's tailnet name
- fix(host): host move keeps the target's data and gets the reader image
- fix(images): the CA reaches the Features; print the Dockerfile
- fix(host): name the move machine's table test, give the verb a skill
- feat(host): hq host move, a resumable move of a host and its pods
- feat(container): copy a pod's volumes from one host to another
- fix(images): Feature test harness root; antigravity test runs alone
- fix(host): keep the expiry timer out of the runner's job cleanup
- feat(images): the base image becomes Dev Container Features
- feat(fleet): report pods idle past sync.idleReportDays
- feat(host): an ephemeral host stops itself at a hard TTL
- fix(orchestrator): exec deadline, secrets, rekey; pod model pure
- feat(orchestrator): an exec provider: a program hands over a machine
- fix(orchestrator): checkpoints keep secrets out, restores are retryable
- fix(images): the signer pins its branch, every engine image is checked
- feat(orchestrator): pod checkpoints, container checkpoint and restore
- fix(orchestrator): pod run: no root, stoppable, installs, cache declared
- fix(orchestrator): the profiles table reaches no runtime
- fix(orchestrator): budget covers place, disk and every applying verb
- fix(orchestrator): the machine's billing type stays in its module
- fix(images): a checker that cannot be pulled is not a missing signature
- fix(images): carry publish-images, name the signer in the quickstart
- feat(orchestrator): hq pod run: the uncommitted tree, its exit code
- feat(images)!: multi-arch signed images, base pulled from a mirror
- feat(orchestrator): a money budget on the host spec
- fix(orchestrator): check gateway archives, refuse old images
- fix(orchestrator): the docker template runs hq as root for runAs root
- fix(orchestrator): no readiness probe for a cluster host
- fix(pod): the git token is one person's machine's, and leaves with it
- feat(orchestrator): hq gateway backup and hq gateway restore
- feat(pod): a host with no gateway hands pods the platform's git token
- fix(orchestrator): cache volumes: uv copy, isolation, booted smoke
- feat(orchestrator)!: profiles as data, and a doctor per profile
- fix(coordinator): channel session as its own agent, tag-free content
- fix(orchestrator): close the gaps the review of the stage runtime found
- feat(orchestrator): a kind cluster on this machine as a machine step
- feat(orchestrator): cache volumes keyed by lockfile
- feat(coordinator): push board events into a session with mcp --channel
- feat(orchestrator)!: profiles name what you hand HQ
- fix(coordinator): serve the HQ's .hq/.agents/skills with mcp --skills
- feat(orchestrator): a machine host's runtime is stage resources
- fix(orchestrator): server shell path, runtime refusal first, prose
- feat(coordinator): serve the HQ's skills over MCP with mcp --skills
- fix(images): keep the library copy until skills are served over MCP
- feat(orchestrator)!: host spec says machine, runtime and transport
- feat(images): copy library skills only for harnesses without MCP skills
- fix(pod): the model names its secrets, its needs and its sizes
- fix(images): pin Claude Code 2.1.351, which opens MCP by discover
- feat(coordinator): speak MCP revision 2026-07-28 in coordinator mcp
- refactor(pod): a portable pod model the compose runtime renders
- test(host): stop the --ephemeral test at the store, off the network
- feat(host): host up --ephemeral for a host that is the runner

## v2.2.0 (2026-12-17)

- test(images): list the machine proxy's sudoers drop-in with its reason
- fix(host): host down on this machine stops what host up started
- fix(container): print a loopback origin as http after provision
- fix(host): say this machine, not ssh, for a local transport
- fix(images): read the machine's proxy from the member env file
- fix(container): open a container's routes under the loopback zone
- feat(images): trust the machine's proxy named by the standard env
- fix(container): pull, then up, so each service's pull policy holds
- feat(container): a shell and loopback cards for a pod on this machine
- feat(host): origins on the loopback, and a pod's way to the gateway
- feat(host): a local host on the loopback, under localhost
- feat(host): build a host's images on the machine itself
- feat(host): a converge that leaves its owner's machine alone
- feat(schema): compute local, access local and a host with no zone
- feat(host): a local runner behind the host transport

## v2.1.7 (2026-12-16)

- fix(client): the image copies the brand packs; types resolve from the client
- fix(client): keep radix-ui on 1.8.1
- fix(client): drop the 'Then back to' line from the sign-in card
- fix(orchestrator): the replica file may name a brand pack by id
- fix(client): type the brand alias against the pack both trees carry
- refactor(client): type the whole client strictly, drop unused exports
- refactor(client): rename the client's sources to TypeScript

## v2.1.6 (2026-12-15)

Maintenance and fixes.

## v2.1.5 (2026-12-15)

- feat(orchestrator): approve a reviewed plan, rotate the key softly
- feat(orchestrator): host down needs --yes; --dry-run lists the steps

## v2.1.4 (2026-12-14)

- refactor(orchestrator): one verb table; machines; drop unused code
- refactor(coordinator): one verb table, strict options, safer login
- refactor(orchestrator): the stage lock is a reading, not a machine
- fix(orchestrator): refuse an ssh login or address read as an option
- fix(orchestrator): fleet bump resumes a branch left without a pull

## v2.1.3 (2026-12-14)

Maintenance and fixes.

## v2.1.2 (2026-12-12)

Maintenance and fixes.

## v2.1.1 (2026-12-12)

- feat(host): the sealed inbox takes npmToken, for a first publish

## v2.1.0 (2026-12-11)

- fix(examples): the examples declare the engine range of 2.1.0
