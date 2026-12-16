# Changelog

One section per release, newest first: the conventional commit subjects since the release before it.
What stays the same between releases, and how a removal is announced, is in
[docs/stability.md](docs/stability.md). To take a release into a copy you run, see
[UPGRADING.md](UPGRADING.md).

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
