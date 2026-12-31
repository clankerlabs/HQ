import { STARTER_SCRIPT } from "../runtime/in-place/render.ts";

/** The GitHub workflow that proves the setup: it runs the repository's own script on a fresh runner. */
export const CHECK_FILE = ".github/workflows/sandbox-setup.yml";

const FIRST = "# Written by `hq setup repo`";
export const isOurCheck = (text: string): boolean => text.startsWith(FIRST);

export function renderCheck(o: {
  name: string;
  /** The dev-container file the setup is made from. */
  devcontainer: string;
  lockfile?: string | undefined;
  /** The variables the setup waits for: the check reads each from the repository's Actions secrets. */
  secrets: readonly string[];
}): string {
  const paths = [
    ".devcontainer/**",
    ...(o.devcontainer.startsWith(".devcontainer/") ? [] : [o.devcontainer]),
    CHECK_FILE,
    ...(o.lockfile ? [o.lockfile] : []),
  ];
  const env = o.secrets.length
    ? `        env:\n${o.secrets.map((s) => `          ${s}: \${{ secrets.${s} }}\n`).join("")}`
    : "";
  // A pull request of a fork gets no secret, so there the check could only fail.
  const only = o.secrets.length
    ? "    if: github.event.pull_request.head.repo.fork != true\n"
    : "";
  return `${FIRST}: sets this repository up on a fresh machine, as a cloud agent's sandbox
# is, whenever a pull request changes what that depends on. It can only read the repository.
name: Sandbox setup

on:
  pull_request:
    paths:
${paths.map((p) => `      - ${JSON.stringify(p)}\n`).join("")}  workflow_dispatch:

permissions:
  contents: read

jobs:
  setup:
    name: The sandbox sets up
${only}    runs-on: ubuntu-24.04
    timeout-minutes: 20
    steps:
      - uses: actions/checkout@11d5960a326750d5838078e36cf38b85af677262 # v4.4.0
        with:
          persist-credentials: false
      - uses: actions/setup-node@49933ea5288caeca8642d1e84afbd3f7d6820020 # v4.4.0
        with:
          node-version: 22
      - name: Set it up
${env}        run: bash ${STARTER_SCRIPT}
      - name: Nothing was left out
        run: |
          jq '{status, repos, warnings, steps}' /var/lib/hq-sandbox/last.json
          jq -e '.status == "ok" and (.repos | length > 0 and all(.state == "ok"))' /var/lib/hq-sandbox/last.json > /dev/null
      - name: A second run, and a command in it
${env}        run: |
          bash ${STARTER_SCRIPT}
          bash ${STARTER_SCRIPT} --in ${o.name} true
`;
}
