# Contributing

The way to contribute is to open an issue. Pull requests are off: changes are made in the source repository and
arrive here as releases.

A vulnerability is not reported in an issue: follow [SECURITY.md](SECURITY.md), which uses GitHub's private
vulnerability reporting.

In the issue, describe the problem and, if you have one in mind, the change you would make. Include the release tag you tested,
what you did, what you expected and what happened. A maintainer answers there, and a fix ships in the next release. Send a
patch only when a maintainer asks for one in the issue; they say there how to send it.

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
