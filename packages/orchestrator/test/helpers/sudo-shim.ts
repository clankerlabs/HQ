/**
 * A `sudo` for sourced-entrypoint tests that behaves like sudo's
 * `env_reset` PLUS its named pass-through: NOTHING crosses except PATH,
 * HOME and the names a `--preserve-env=A,B` on the call lists (each one
 * only when set in the caller). So a test that starts the entrypoint with a
 * sentinel token in ITS env genuinely fails if the entrypoint ever names
 * that variable in a `--preserve-env=` on the path under test — the
 * assertion is the entrypoint's property, not the shim's.
 */
export const SUDO_SHIM = `
sudo() {
  local -a keep=()
  local n names
  while [ $# -gt 0 ]; do
    case "$1" in
      --preserve-env=*)
        IFS=, read -ra names <<< "\${1#--preserve-env=}"
        for n in "\${names[@]}"; do [ -z "\${!n+x}" ] || keep+=("$n=\${!n}"); done
        shift ;;
      -u) shift 2 ;;
      -H) shift ;;
      *) break ;;
    esac
  done
  env -i PATH="$PATH" HOME="$HOME" "\${keep[@]}" "$@"
}
`;
