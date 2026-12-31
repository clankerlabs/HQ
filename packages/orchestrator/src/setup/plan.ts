import {
  hostSecretNames,
  storableOptionalSecretNames,
} from "../host/secrets.ts";
import { secretsList } from "../host/stored-secrets.ts";
import { type HostEngineDeps } from "../host/deps.ts";
import type { HostSpec } from "../schema/host.ts";
import {
  credentialFor,
  phoneRoute,
  type Credential,
  type Method,
} from "./credential-catalog.ts";

/**
 * `orchestrator setup plan --host <id>`: which credentials the host still needs,
 * where each one comes from and who acts. Read-only. The set of names is the
 * spec's own (`hostSecretNames` / `optionalHostSecretNames`); the store is
 * asked for NAMES only, so no value is read, printed or logged; the "how" is
 * the catalog's (`credential-catalog.ts`).
 */
interface PlanRow extends Credential {
  required: boolean;
  /** `stored`: the store holds it. `missing`: it does not. `unknown`: the store could not be read. */
  state: "stored" | "missing" | "unknown";
}

export interface SetupPlanReport {
  host: string;
  rows: PlanRow[];
  /** Why the store could not be read, when it could not (no value is ever in it). */
  storeError?: string;
  /** Every required credential is stored. */
  ok: boolean;
}

export async function setupPlan(
  spec: HostSpec,
  deps: HostEngineDeps,
): Promise<SetupPlanReport> {
  const required = hostSecretNames(spec);
  const optional = storableOptionalSecretNames(spec).filter(
    (n) => !required.includes(n),
  );
  // A host that reads no stored credential has nothing to look up: the store is not opened, because
  // opening it can need the network (a bucket) and "nothing to do"
  // must be the answer on a machine with none.
  let held: Set<string> | undefined = new Set();
  let storeError: string | undefined;
  if (required.length + optional.length > 0) {
    try {
      held = new Set(await secretsList(spec, deps));
    } catch (e) {
      held = undefined;
      storeError = e instanceof Error ? e.message.split("\n")[0]! : String(e);
    }
  }
  const rows: PlanRow[] = [
    ...required.map((n) => ({ n, required: true })),
    ...optional.map((n) => ({ n, required: false })),
  ].map(({ n, required: r }) => ({
    ...credentialFor(spec, n),
    required: r,
    state: held ? (held.has(n) ? "stored" : "missing") : "unknown",
  }));
  return {
    host: spec.id,
    rows,
    ...(storeError ? { storeError } : {}),
    ok: !storeError && rows.every((r) => !r.required || r.state === "stored"),
  };
}

const GROUPS: { method: Method; title: string }[] = [
  { method: "engine", title: "The engine does these (no action from you)" },
  { method: "github-app", title: "One approval in your browser" },
  { method: "ssh-keypair", title: "On your server" },
  {
    method: "console",
    title: "Create these yourself, in each vendor's console",
  },
];

export function renderSetupPlan(r: SetupPlanReport): string {
  const lines: string[] = [`Credentials for host ${r.host}`];
  if (r.storeError)
    lines.push(
      `  the store could not be read (${r.storeError}): every credential is listed as not yet stored`,
    );
  const todo = r.rows.filter((x) => x.state !== "stored");
  if (!todo.length)
    lines.push("  everything this host reads is stored; nothing to do");
  for (const g of GROUPS) {
    const rows = todo.filter((x) => x.method === g.method);
    if (!rows.length) continue;
    lines.push("", `${g.title}:`);
    for (const x of rows) {
      lines.push(
        `  ${x.required ? "needs   " : "optional"} ${x.name}: ${x.what}`,
        `           ${x.how}`,
      );
      if (x.scope) lines.push(`           permissions: ${x.scope}`);
    }
  }
  const stored = r.rows.filter((x) => x.state === "stored");
  if (stored.length)
    lines.push("", `already stored: ${stored.map((x) => x.name).join(", ")}`);
  if (todo.some((x) => x.method === "console"))
    lines.push(
      "",
      `Put the values you create in a private file (\`umask 077\`, NAME=value lines), then \`hq secrets import --host ${r.host} --env-file <file> --dry-run\` and again without \`--dry-run\`. Never paste a value into a chat.`,
      phoneRoute(r.host),
    );
  return lines.join("\n");
}
