#!/usr/bin/env bash
# stage-terraform.sh <file>
#
# <file> is what `infra stage` printed. When the stage is a Terraform folder, puts the program it is written for on
# this runner, at the exact version it pins (install-terraform.sh), and prints the folder to put first on PATH.
# Any other stage: installs nothing and prints nothing.
set -euo pipefail
program="$(node -e '
  const { terraform: t } = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"));
  if (t && !t.version) { console.error(`::error::the Terraform folder ${t.dir} pins no exact version of ${t.command}: write it in the folder (.terraform-version, or .opentofu-version for OpenTofu); this run installs exactly that version`); process.exit(1); }
  if (t) console.log(`${t.command} ${t.version}`);
' "$1")"
[ -n "$program" ] || exit 0
into="$RUNNER_TEMP/terraform/${program// /-}"
[ -x "$into/${program% *}" ] || "$(dirname "$0")/install-terraform.sh" "${program% *}" "${program#* }" "$into" >&2
echo "$into"
