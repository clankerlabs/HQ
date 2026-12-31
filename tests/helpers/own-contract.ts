import * as path from "node:path";
import { loadDefinition } from "../../packages/orchestrator/src/infra/repo.ts";
import { buildStaticContract } from "../../packages/orchestrator/src/infra/static-contract.ts";
import { toolkitVersion } from "../../packages/orchestrator/src/init/init.ts";

/**
 * This repository's own static-site contract, built the way every job builds it: from the `static`
 * block of `orchestrator.config.ts`. Nothing about it is a committed file.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- a test reads nested contract fields freely
export type Contract = Record<string, any>;

export async function ownContract(): Promise<Contract> {
  const def = await loadDefinition(
    path.resolve(import.meta.dirname, "..", "..", "orchestrator.config.ts"),
  );
  const contract = buildStaticContract(def, toolkitVersion());
  if (!contract) throw new Error("orchestrator.config.ts has no static block");
  return contract as Contract;
}
