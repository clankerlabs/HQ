/**
 * The static-site toolkit (`orchestrator/`) reads its Cloudflare credentials from the
 * orchestrator's store (`environments.<env>.orchestrator`), through the ONE state
 * token the job environment holds. The retired Pulumi source is gone, so
 * nothing here may install a Pulumi CLI or name a Pulumi stack.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { ROOT, read } from "./helpers/repository.ts";
import { ownContract } from "./helpers/own-contract.ts";

// A repository's own contract is built from the `static` block of its `orchestrator.config.ts`. The
// published copy's config declares the standard and no static site (an adopter writes theirs), so
// there the examples are the whole subject.
const OWN = "(built from orchestrator.config.ts)";
const ownConfig = path.join(ROOT, "orchestrator.config.ts");
const hasOwnConfig =
  fs.existsSync(ownConfig) &&
  /^\s*static\s*:/m.test(fs.readFileSync(ownConfig, "utf8"));

describe("the toolkit's credential source is the orchestrator", () => {
  it("every example contract and this repository's own contract name the orchestrator source in every environment, and no other", async () => {
    const dir = path.join(ROOT, "packages/orchestrator/src/deploy/examples");
    const files = [
      ...fs
        .readdirSync(dir)
        .filter((f) => f.endsWith(".json"))
        .map((f) => path.join("packages/orchestrator/src/deploy/examples", f)),
      ...(hasOwnConfig ? [OWN] : []),
    ];
    assert.ok(files.length > (hasOwnConfig ? 1 : 0));
    const own = hasOwnConfig ? await ownContract() : undefined;
    for (const f of files) {
      const c =
        f === OWN
          ? own
          : JSON.parse(fs.readFileSync(path.join(ROOT, f), "utf8"));
      for (const [env, release] of Object.entries(
        c.environments as Record<
          string,
          { pulumi?: unknown; orchestrator?: { tokenEnv: string } }
        >,
      )) {
        assert.deepEqual(
          { file: f, env, pulumi: release.pulumi },
          {
            file: f,
            env,
            pulumi: undefined,
          },
        );
        assert.deepEqual(
          {
            file: f,
            env,
            tokenEnv: release.orchestrator?.tokenEnv,
          },
          { file: f, env, tokenEnv: "REPLICATOR_STATE_TOKEN" },
        );
      }
    }
  });

  it("the action installs no Pulumi CLI and pipes nothing into a shell", () => {
    const action = read(".github/actions/static-site/action.yml");
    assert.doesNotMatch(action, /pulumi/i);
    assert.doesNotMatch(action, /\|\s*sh\b/);
  });

  it("the toolkit has no Pulumi module", () => {
    assert.equal(
      fs.existsSync(
        path.join(ROOT, "packages/orchestrator/src/deploy/pulumi.ts"),
      ),
      false,
    );
  });
});
