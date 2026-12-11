import type { SstRunner } from "../../src/infra/driver.js";
import { decodeSecretName, encodeSecretName } from "../../src/infra/names.js";
import { unwrapValue, wrapValue } from "../../src/infra/secrets.js";

/**
 * A fake infrastructure binary for the orchestrator secret store:
 *
 *   secret list …        → `NAME=value` lines (the engine's names, encoded as the store spells them)
 *   secret set NAME …    → the value on stdin, written into `store`
 *   state export …      → `o.stateExport` as JSON (default: an empty state)
 *   install …           → nothing to do
 *
 * One `store` map is both the source and the sink, so a test that mints a
 * keypair reads it back through the same provider. Every `secret` call is
 * recorded in `calls` (the binary's own argv, `--stage …` included) for the
 * pins that a value must never be in argv.
 */
export function fakeSecretStore(
  store: Record<string, string>,
  o: { stateExport?: unknown } = {},
): {
  calls: string[][];
  run: SstRunner;
} {
  const calls: string[][] = [];
  const run: SstRunner = async (args, opts) => {
    if (args[0] === "install") return { code: 0, stdout: "", stderr: "" };
    calls.push([...args]);
    if (args[0] === "secret" && args[1] === "set") {
      store[decodeSecretName(args[2]!)!] = unwrapValue(opts.input ?? "");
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
            .join("\n") + "\n",
      };
    throw new Error(`fakeSecretStore: unexpected argv ${args.join(" ")}`);
  };
  return { calls, run };
}
