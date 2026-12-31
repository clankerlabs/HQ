/**
 * Apply a host's PROGRAM and nothing else: preview behind the gate, apply,
 * check the outputs, and require the next preview to be empty.
 *
 * Not a verb. `host up` is this plus the converge over ssh, and a
 * mock cloud has no server to log in to; this is the half a test against one
 * can run for real.
 *
 *   node scripts/apply-host-program.ts <host spec>
 */
import { defaultDeps } from "../src/host/deps.ts";
import { gatedPreview, openHostStack } from "../src/host/stack.ts";
import { loadHostSpec } from "../src/host/spec-file.ts";
import { OUTPUT_ALLOW_LIST } from "../src/host/program.ts";

async function main(): Promise<void> {
  const file = process.argv[2];
  if (!file) throw new Error("usage: apply-host-program.ts <host spec>");
  const deps = defaultDeps();
  const spec = loadHostSpec(file, deps.root);
  const opened = await openHostStack(spec, deps);
  const steps = await gatedPreview(opened.stack, deps);
  console.log(`planned ${steps.length} step(s)`);
  const outputs = await opened.stack.up();
  const extra = Object.keys(outputs).filter(
    (k) => !(OUTPUT_ALLOW_LIST as readonly string[]).includes(k),
  );
  if (extra.length)
    throw new Error(`outputs outside the allow-list: ${extra.join(", ")}`);
  console.log(`outputs: ${Object.keys(outputs).sort().join(", ")}`);
  const again = await gatedPreview(
    (await openHostStack(spec, deps)).stack,
    deps,
  );
  if (again.length)
    throw new Error(
      `the second plan is not empty: ${again.map(([op, type]) => `${op} ${type}`).join("; ")}`,
    );
  console.log("second plan: nothing changes");
}

main().catch((e: unknown) => {
  console.error(e instanceof Error ? (e.stack ?? e.message) : e);
  process.exit(1);
});
