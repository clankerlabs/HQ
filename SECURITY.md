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

Before exposing a host to the internet, read the hosts page ([docs/hosts.md](docs/hosts.md)): the internal
listener must stay on a private network, and the credentials a host holds are equivalent to administrator
access to the fleet.
