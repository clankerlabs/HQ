#!/usr/bin/env bash
# The test library a Feature's test.sh sources as `dev-container-features-test-lib`, with the same
# three functions the Dev Containers CLI's own has (`check`, `checkMultiple`-free, `reportResults`),
# for running the tests where that CLI is not (features/test-features.sh installs this file under
# that name). The CLI's own library satisfies the same test.sh.
FAILED=()
check() {
  local label="$1"
  shift
  echo -e "\n🧪  Testing $label"
  if "$@"; then
    echo "✅  Passed '$label'!"
    return 0
  fi
  echo "❌  $label check failed."
  FAILED+=("$label")
  return 1
}
reportResults() {
  if [ "${#FAILED[@]}" -ne 0 ]; then
    echo -e "\n💥  Failed tests: ${FAILED[*]}"
    exit 1
  fi
  echo -e "\n💯  All passed!"
  exit 0
}
