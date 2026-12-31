import assert from "node:assert/strict";
import { afterEach, before, describe, it } from "node:test";
import { assertParts } from "@clankerlabs/common/testing";
import { runProgram } from "./helpers/pulumi-monitor.ts";
import { orchestrator } from "../src/index.ts";
import {
  PolicyError,
  activePolicy,
  checkLabels,
  checkRegion,
} from "../src/app/policy.ts";
import { installMocks } from "./helpers/pulumi-mock.ts";

before(async () => {
  await installMocks();
});

const POLICY = {
  allowedRegions: ["hel1", "WEUR", "aws-eu-central-1"],
  requiredLabels: { team: "", env: "prod" },
};

describe("activePolicy", () => {
  it("reads ORCHESTRATOR_POLICY, and is empty without it", () => {
    assert.deepEqual(activePolicy({}), {});
    assert.deepEqual(
      activePolicy({ ORCHESTRATOR_POLICY: JSON.stringify(POLICY) }),
      POLICY,
    );
    assert.throws(() => activePolicy({ ORCHESTRATOR_POLICY: "nope" }), {
      message: /JSON/,
    });
    assert.throws(() => activePolicy({ ORCHESTRATOR_POLICY: "[]" }), {
      message: /object/,
    });
  });
});

describe("checkRegion", () => {
  it("refuses a plain location outside the list, naming the rule", () => {
    assert.throws(() => checkRegion("Server", "origin", "ash", POLICY), {
      message:
        /^policy region: Server `origin` is in `ash`; allowed: hel1, WEUR, aws-eu-central-1/,
    });
    try {
      checkRegion("Server", "origin", "ash", POLICY);
    } catch (e) {
      assert.equal((e as PolicyError).rule, "region");
    }
  });
  it("accepts an allowed one (any case), no list, and a value not yet known", () => {
    assert.doesNotThrow(() => checkRegion("Server", "o", "HEL1", POLICY));
    assert.doesNotThrow(() => checkRegion("Server", "o", "ash", {}));
    assert.doesNotThrow(() => checkRegion("Server", "o", undefined, POLICY));
    assert.doesNotThrow(() => checkRegion("Server", "o", {}, POLICY));
  });
});

describe("checkLabels", () => {
  it("refuses a missing key and a wrong value, naming the rule", () => {
    assert.throws(() => checkLabels("Server", "o", { env: "prod" }, POLICY), {
      message: /^policy label: Server `o` has no `team` label/,
    });
    assert.throws(
      () => checkLabels("Server", "o", { team: "a", env: "dev" }, POLICY),
      { message: /label `env` is `dev`; required: `prod`/ },
    );
    assert.throws(() => checkLabels("Server", "o", undefined, POLICY), {
      message: /policy label/,
    });
  });
  it("accepts matching labels and no requirement", () => {
    assert.doesNotThrow(() =>
      checkLabels("Server", "o", { team: "a", env: "prod" }, POLICY),
    );
    assert.doesNotThrow(() => checkLabels("Server", "o", undefined, {}));
  });
});

describe("the components", () => {
  const SAVED = process.env.ORCHESTRATOR_POLICY;
  afterEach(() => {
    if (SAVED === undefined) delete process.env.ORCHESTRATOR_POLICY;
    else process.env.ORCHESTRATOR_POLICY = SAVED;
  });
  const withPolicy = () => {
    process.env.ORCHESTRATOR_POLICY = JSON.stringify(POLICY);
  };
  const server = {
    sshPublicKey: "ssh-ed25519 AAAA test",
    cloudflareRanges: ["173.245.48.0/20"],
    serverType: "cx22",
  };

  it("Server outside an allowed region fails the run, naming the rule", async () => {
    withPolicy();
    await assert.rejects(
      runProgram(async () => {
        new orchestrator.Server("origin", {
          ...server,
          location: "ash",
          labels: { team: "x", env: "prod" },
        });
        return {};
      }),
      { message: /policy region: Server `origin` is in `ash`/ },
    );
  });

  it("Server without the required labels fails the run, naming the rule", async () => {
    withPolicy();
    await assert.rejects(
      runProgram(async () => {
        new orchestrator.Server("origin", { ...server, location: "hel1" });
        return {};
      }),
      { message: /policy label: Server `origin` has no `team` label/ },
    );
  });

  it("Server in an allowed region with its labels is created", async () => {
    withPolicy();
    const { run } = await runProgram(async () => {
      new orchestrator.Server("origin", {
        ...server,
        location: "hel1",
        labels: { team: "x", env: "prod" },
      });
      return {};
    });
    assert.equal(
      run.byName("origin-server").type,
      "hcloud:index/server:Server",
    );
  });

  it("Bucket and Postgres outside an allowed region fail the run", async () => {
    withPolicy();
    await assert.rejects(
      runProgram(async () => {
        new orchestrator.Bucket("data", {
          accountId: "a".repeat(32),
          bucket: "b",
          location: "APAC",
        });
        return {};
      }),
      { message: /policy region: Bucket `data` is in `APAC`/ },
    );
    await assert.rejects(
      runProgram(async () => {
        new orchestrator.Postgres("db", {
          apiKey: "k",
          project: "p",
          region: "aws-us-east-1",
        });
        return {};
      }),
      { message: /policy region: Postgres `db` is in `aws-us-east-1`/ },
    );
  });

  it("without a policy nothing is refused", async () => {
    delete process.env.ORCHESTRATOR_POLICY;
    const { run } = await runProgram(async () => {
      new orchestrator.Server("origin", { ...server, location: "ash" });
      return {};
    });
    assertParts(run.byName("origin-server").inputs, {
      location: "ash",
    });
  });
});
