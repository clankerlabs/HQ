# Changelog

One section per release, newest first: the conventional commit subjects since the release before it.
What stays the same between releases, and how a removal is announced, is in
[docs/stability.md](docs/stability.md). To take a release into a copy you run, see
[UPGRADING.md](UPGRADING.md).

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

No notable changes.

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

No notable changes.

## v2.1.2 (2026-12-12)

No notable changes.

## v2.1.1 (2026-12-12)

- feat(host): the sealed inbox takes npmToken, for a first publish

## v2.1.0 (2026-12-11)

- fix(examples): the examples declare the engine range of 2.1.0
