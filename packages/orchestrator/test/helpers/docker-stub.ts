/**
 * A `docker` stand-in for a script that runs on a fake host: it succeeds, and it
 * READS STDIN for `docker login`, as the real one does. A stub that just exits 0
 * races the script's `printf "$TOKEN" | docker login --password-stdin`: when the
 * stub exits first the writer dies of SIGPIPE (exit 141 under `pipefail`), which
 * only shows on a loaded machine.
 */
export const STDIN_DRAINING_DOCKER =
  '#!/bin/sh\n[ "$1" = login ] && cat > /dev/null\nexit 0\n';
