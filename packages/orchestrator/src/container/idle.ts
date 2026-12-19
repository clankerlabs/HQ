import { shellQuote } from "../host/shell.js";

/**
 * Pods that nobody uses, reported and never touched. A developer's pod keeps no TTL (nobody's work is
 * stopped by a clock); with `sync.idleReportDays: N` the `fleet sync` summary says which running pods
 * have had no file written in their workspace for N days, so their owner can be asked. The idle
 * pod stays running: `fleet sync` stops and removes nothing here.
 *
 * Activity is a file written in a running container's working directory (`.git` and `node_modules`
 * left out: a fetch or an install is not work). `find` stops at the first file it sees, so a busy
 * workspace costs one listing step and an idle one costs one walk. A pod with no running container,
 * or whose containers cannot answer, is not reported: there is nothing to say about it.
 */

/** The script: prints `idle-pod=<project>` for each pod with a running container and no recent file. */
export function idleScript(projects: readonly string[], days: number): string {
  const list = projects.map(shellQuote).join(" ");
  return `set -u
mins=${Math.round(days * 1440)}
for p in ${list}; do
  names=$( { docker ps --filter "label=hq.pod=$p" --format '{{.Names}}'; docker ps --filter "label=com.docker.compose.project=$p" --format '{{.Names}}'; } 2>/dev/null | sort -u)
  [ -n "$names" ] || continue
  checked=0; active=0
  for c in $names; do
    wd=$(docker inspect -f '{{.Config.WorkingDir}}' "$c" 2>/dev/null) || continue
    case "$wd" in /?*) ;; *) continue ;; esac
    out=$(docker exec "$c" find "$wd" -xdev \\( -name node_modules -o -name .git \\) -prune -o -type f -mmin "-$mins" -print -quit 2>/dev/null) || continue
    checked=1
    [ -n "$out" ] && active=1
  done
  [ "$checked" = 1 ] && [ "$active" = 0 ] && echo "idle-pod=$p"
done
echo "idle-done=1"
`;
}

/** The projects `idleScript` printed. */
export function parseIdle(output: string): string[] {
  return [...output.matchAll(/^idle-pod=(.+)$/gm)].map((m) => m[1]!.trim());
}

/** What the summary says in the pod's detail. */
export function idleNote(days: number): string {
  return `idle: no file written for ${days} day${days === 1 ? "" : "s"} (sync.idleReportDays; reported only, the pod keeps running)`;
}
