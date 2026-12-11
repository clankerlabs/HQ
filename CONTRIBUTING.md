# Contributing

Changes to this replica are made in its source repository and arrive here as releases, so a pull
request against this copy is not merged as is.

A vulnerability is not a contribution and is not reported in an issue or a patch: follow
[SECURITY.md](SECURITY.md), which uses GitHub's private vulnerability reporting.

To suggest a change, open an issue describing the problem and the change you would make. A maintainer
answers there and says how to hand the patch over. Include the release tag you tested. Keep the patch focused on one change, and make sure you
understand the code it touches: a large change with little context costs more review time than it saves.

## Working in your own copy

`pnpm install` installs a git hook (husky) that refuses a commit message that is not conventional:
`type(scope): description`, with the first line at most 72 characters. The types are `feat`, `fix`, `docs`,
`style`, `refactor`, `perf`, `test`, `build`, `ci`, `chore` and `revert`. A commit also runs the formatter and
the linter on the files it changes. Run `pnpm run verify` before a push.

## Terms of a patch

By emailing a patch, you certify that you wrote it or have the right to submit it, and you license it
under the Apache License 2.0 of this repository. You also grant the owner of this repository a perpetual, irrevocable, worldwide,
royalty-free, transferable, sublicensable licence to use, modify, combine, relicense, redistribute or
publish the patch under any licence.
