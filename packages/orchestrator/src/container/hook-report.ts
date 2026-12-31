import { shellQuote } from "../host/converge.ts";
import type { SshTarget } from "../transport/ssh.ts";
import type { VerifyDeps } from "./verify-result.ts";

// What the entrypoint's `run_hooks` wrote this boot (`/run/factory/hooks.tsv`:
// `<list>\t<name>\t<ok|failed>\t<exit>`, the tail of a FAILED hook's output
// in `/run/factory/hooks/<list>-<i>.log`). A fatal hook that failed never
// reached the bootstrap marker, so `awaitBootstrap` already named it; this
// is for the NON-fatal ones — `lifecycle.bestEffort` in a dev-container file
// — whose failure is one `WARNING:` line in `docker logs` that no
// run would otherwise surface. Each becomes a warning on the card, with the tail.
const HOOKS_REPORT_PATH = "/run/factory/hooks.tsv";

const HOOKS_LOG_DIR = "/run/factory/hooks";

export function hookReportScript(containers: readonly string[]): string {
  for (const c of containers)
    if (!/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(c))
      throw new Error(`not a container name: ${JSON.stringify(c)}`);
  // The report is read on the HOST (bash, real tabs); the container only
  // `cat`s. `i` is the hook's index within its list — the entrypoint's log
  // file name — and restarts when the list changes (lists run in sequence).
  return `set -u
TAB="$(printf '\\t')"
for C in ${containers.join(" ")}; do
  echo "factory-hooks $C begin"
  REPORT="$(docker exec "$C" cat ${shellQuote(HOOKS_REPORT_PATH)} 2>/dev/null || true)"
  i=0; prev=""
  while IFS= read -r line; do
    [ -n "$line" ] || continue
    list="\${line%%$TAB*}"
    if [ "$list" != "$prev" ]; then i=0; prev="$list"; fi
    printf 'hook\\t%s\\n' "$line"
    case "$line" in *"\${TAB}failed\${TAB}"*)
      LOGF=${shellQuote(HOOKS_LOG_DIR)}/"$list-$i.log"
      if docker exec "$C" test -f "$LOGF" 2>/dev/null; then echo "hook-log-begin"; docker exec "$C" cat "$LOGF" 2>/dev/null || true; echo; echo "hook-log-end"; fi;;
    esac
    i=$((i+1))
  done <<< "$REPORT"
  echo "factory-hooks $C end"
done
`;
}

export interface HookResult {
  container: string;
  list: string;
  name: string;
  ok: boolean;
  exit: number;
  /** The last lines of a failed hook's output, when the report kept them. */
  tail?: string | undefined;
}

export function parseHookReport(output: string): HookResult[] {
  const out: HookResult[] = [];
  let container = "";
  const lines = output.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const begin = /^factory-hooks (\S+) begin$/.exec(line);
    if (begin) {
      container = begin[1]!;
      continue;
    }
    if (!container || !line.startsWith("hook\t")) continue;
    const [list, name, status, exit] = line.slice(5).split("\t");
    if (!list || !name || !status) continue;
    const r: HookResult = {
      container,
      list,
      name,
      ok: status === "ok",
      exit: Number(exit ?? "0"),
    };
    if (lines[i + 1] === "hook-log-begin") {
      const end = lines.indexOf("hook-log-end", i + 2);
      if (end !== -1) {
        r.tail = lines
          .slice(i + 2, end)
          .join("\n")
          .replace(/\n+$/, "");
        i = end;
      }
    }
    out.push(r);
  }
  return out;
}

/** The warnings the failed hooks become, one per hook: container, list, name, exit, and the tail indented. */
export function hookWarnings(results: readonly HookResult[]): string[] {
  return results
    .filter((r) => !r.ok)
    .map((r) => {
      const head = `${r.container}: hook '${r.name}' (hooks.${r.list}) failed non-fatally (exit ${r.exit}) — the container is up without it`;
      if (!r.tail) return head;
      return `${head}\n${r.tail
        .split("\n")
        .map((l) => `    ${l}`)
        .join("\n")}`;
    });
}

/** After the bootstrap gate: read every member's hook report and turn failures into warnings. */
export async function collectHookWarnings(c: {
  containers: readonly string[];
  target: SshTarget;
  deps: VerifyDeps;
}): Promise<string[]> {
  if (!c.containers.length) return [];
  let output: string;
  try {
    output = await c.deps.ssh.run(c.target, hookReportScript(c.containers), {
      log: c.deps.log,
    });
  } catch (error) {
    return [`the hook report could not be read: ${(error as Error).message}`];
  }
  const results = parseHookReport(output);
  const failed = results.filter((r) => !r.ok);
  c.deps.log(
    `verify: ${results.length} lifecycle hook(s) ran, ${failed.length} failed non-fatally`,
  );
  return hookWarnings(results);
}
