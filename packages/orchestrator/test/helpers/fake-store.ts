import type { SstRunner } from "../../src/infra/driver.js";
import { decodeSecretName, encodeSecretName } from "../../src/infra/names.js";
import { unwrapValue, wrapValue } from "../../src/infra/secrets.js";

/**
 * A fake infrastructure binary for the orchestrator secret store:
 *
 *   secret list …        → `NAME=value` lines (the engine's names, encoded as the store spells them)
 *   secret set NAME …    → the value on stdin, written into `store`
 *   secret remove NAME … → the entry deleted; a name the store does not hold fails, as the binary does
 *   state export …      → `o.stateExport` as JSON (default: an empty state)
 *   install …           → nothing to do
 *
 * One `store` map is both the source and the sink, so a test that mints a
 * keypair reads it back through the same provider. Every `secret` call is
 * recorded in `calls` (the binary's own argv, `--stage …` included) for the
 * pins that a value must never be in argv.
 *
 * The record of when a value was stored (infra/secret-meta.ts) is a second
 * entry of the same store under a `Meta…` name; the fake keeps those in `meta`
 * (stored name → the record's JSON), so `store` holds values only.
 */
export function fakeSecretStore(
  store: Record<string, string>,
  o: { stateExport?: unknown } = {},
): {
  calls: string[][];
  run: SstRunner;
  meta: Record<string, string>;
} {
  const calls: string[][] = [];
  const meta: Record<string, string> = {};
  const run: SstRunner = async (args, opts) => {
    if (args[0] === "install") return { code: 0, stdout: "", stderr: "" };
    calls.push([...args]);
    if (args[0] === "secret" && args[1] === "set") {
      if (args[2]!.startsWith("Meta")) {
        meta[args[2]!] = opts.input ?? "";
        return { code: 0, stdout: "", stderr: "" };
      }
      store[decodeSecretName(args[2]!)!] = unwrapValue(opts.input ?? "");
      return { code: 0, stdout: "", stderr: "" };
    }
    if (args[0] === "secret" && args[1] === "remove") {
      const [from, key] = args[2]!.startsWith("Meta")
        ? [meta, args[2]!]
        : [store, decodeSecretName(args[2]!)!];
      if (!(key in from)) return { code: 1, stdout: "", stderr: "not found" };
      delete from[key];
      return { code: 0, stdout: "", stderr: "" };
    }
    if (args[0] === "state" && args[1] === "export")
      return {
        code: 0,
        stderr: "",
        stdout: JSON.stringify(o.stateExport ?? { latest: { resources: [] } }),
      };
    if (args[0] === "secret" && args[1] === "list")
      return {
        code: 0,
        stderr: "",
        stdout:
          Object.entries(store)
            .map(([k, v]) => `${encodeSecretName(k)}=${wrapValue(v)}`)
            .concat(Object.entries(meta).map(([k, v]) => `${k}=${v}`))
            .join("\n") + "\n",
      };
    throw new Error(`fakeSecretStore: unexpected argv ${args.join(" ")}`);
  };
  return { calls, run, meta };
}
