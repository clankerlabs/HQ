import { checkStackOutputs, describeVerdict } from "../src/app/outputs-gate.ts";

/**
 * The reusable workflow's `no-secret-outputs` gate:
 *
 *   orchestrator host outputs --host <id> | node scripts/no-secret-outputs.ts
 *
 * Reads the document on stdin, applies the engine's own allow-list
 * (`src/app/outputs-gate.ts`, `OUTPUT_ALLOW_LIST` in `src/host/program.ts`) and exits
 * 1 with a `::error::` naming the offending keys. It deliberately reads the
 * state through `host outputs` rather than the verb's own result: the point is
 * a second reader of the stack that shares nothing with the verb that just
 * wrote it except the list of names.
 */
async function main(): Promise<void> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  const text = Buffer.concat(chunks).toString("utf8").trim();
  let doc: unknown;
  try {
    doc = JSON.parse(text === "" ? "{}" : text);
  } catch (e) {
    process.stderr.write(
      `::error::no-secret-outputs: stdin is not JSON (${(e as Error).message})\n`,
    );
    process.exit(1);
  }
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) {
    process.stderr.write(
      "::error::no-secret-outputs: expected a JSON object of stack outputs\n",
    );
    process.exit(1);
  }
  const verdict = checkStackOutputs(doc as Record<string, unknown>);
  const refusal = describeVerdict(verdict);
  if (refusal) {
    process.stderr.write(`::error::no-secret-outputs: ${refusal}\n`);
    process.exit(1);
  }
  const keys = Object.keys(doc as object);
  process.stdout.write(
    `no-secret-outputs: OK (${keys.length} output(s): ${keys.join(", ") || "none"})\n`,
  );
}

main().catch((e) => {
  process.stderr.write(`::error::no-secret-outputs: ${(e as Error).message}\n`);
  process.exit(1);
});
