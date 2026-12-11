# Conventional commits, enforced: `type(scope)?: description`, the first line at most
# 72 characters. `prepare` (husky) installs this hook on `pnpm install`; this file is
# MANAGED by the repository standard (the same bytes in every repository).
first=$(head -n1 "$1")
if ! printf '%s\n' "$first" | grep -qE '^(feat|fix|docs|style|refactor|perf|test|build|ci|chore|revert)(\([^)]+\))?!?: [^ ].*$'; then
  echo "ERROR: Commit message must follow conventional format:"
  echo "  type(scope): description"
  echo ""
  echo "Types: feat, fix, docs, style, refactor, perf, test, build, ci, chore, revert"
  echo ""
  echo "Got: $first"
  exit 1
fi
if [ "${#first}" -gt 72 ]; then
  echo "ERROR: Commit message first line is ${#first} characters; max is 72."
  echo ""
  echo "Got: $first"
  exit 1
fi
