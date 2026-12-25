# Security policy

## Report a vulnerability

Report it privately through GitHub's private vulnerability reporting on this repository: open the
**Security** tab and choose **Report a vulnerability**
([direct link](https://github.com/clankerlabs/HQ/security/advisories/new)). Do not open a public issue,
discussion or pull request for it, and do not post it anywhere before it is fixed. This policy lists no email
address: the private report is the one way to reach the maintainer about a vulnerability.

Please include the release tag you run, the component, and the steps to reproduce. The maintainer acknowledges a
report, confirms it, and publishes a fixed release with a note that names the tag that carries the fix.
Fixes are made in the latest release.

The same route is the one for a report under the [code of conduct](CODE_OF_CONDUCT.md), and
[CONTRIBUTING.md](CONTRIBUTING.md) points here for anything that is a vulnerability.

## What `hq setup repo` puts in a repository

A script that runs when a coding agent's session starts is a way in, so read it before you merge it. What HQ writes:

- **The script** (`.devcontainer/sandbox-setup.sh`) names one release of HQ by its full commit id, so what it runs does not
  change unless that line does. It installs that commit's packages from its lockfile, with install scripts off.
  `hq setup repo --print` shows everything it then runs. It runs as root, in a cloud sandbox or a CI runner.
- **The hook** (in the Claude Code settings of the repository) runs that script in a cloud session only. On a person's own computer it does nothing.
- **The check** (the workflow `sandbox-setup.yml`) can read the repository and nothing else, and pins its actions by commit.
  Where the setup needs secrets it reads them by name, and it does not run for a pull request from a fork.

Review a change to any of these, and to `.devcontainer/devcontainer.json`, as you review a change to CI: its hooks are commands.
`hq setup repo --remove` takes them out.

Before exposing a host to the internet, read the hosts page ([docs/hosts.md](docs/hosts.md)): the internal
listener must stay on a private network, and the credentials a host holds are equivalent to administrator
access to the fleet.
