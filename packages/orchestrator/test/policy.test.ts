import { orchestrator } from "../src/index.js";
import {
  PolicyError,
  activePolicy,
  checkLabels,
  checkRegion,
} from "../src/policy.js";
import { installMocks, runProgram } from "./helpers/pulumi-mock.js";

beforeAll(async () => {
  await installMocks();
});

const POLICY = {
  allowedRegions: ["hel1", "WEUR", "aws-eu-central-1"],
  requiredLabels: { team: "", env: "prod" },
};

describe("activePolicy", () => {
  it("reads ORCHESTRATOR_POLICY, and is empty without it", () => {
    expect(activePolicy({})).toEqual({});
    expect(
      activePolicy({ ORCHESTRATOR_POLICY: JSON.stringify(POLICY) }),
    ).toEqual(POLICY);
    expect(() => activePolicy({ ORCHESTRATOR_POLICY: "nope" })).toThrow(/JSON/);
    expect(() => activePolicy({ ORCHESTRATOR_POLICY: "[]" })).toThrow(/object/);
  });
});

describe("checkRegion", () => {
  it("refuses a plain location outside the list, naming the rule", () => {
    expect(() => checkRegion("Server", "origin", "ash", POLICY)).toThrow(
      /^policy region: Server `origin` is in `ash`; allowed: hel1, WEUR, aws-eu-central-1/,
    );
    try {
      checkRegion("Server", "origin", "ash", POLICY);
    } catch (e) {
      expect((e as PolicyError).rule).toBe("region");
    }
  });
  it("accepts an allowed one (any case), no list, and a value not yet known", () => {
    expect(() => checkRegion("Server", "o", "HEL1", POLICY)).not.toThrow();
    expect(() => checkRegion("Server", "o", "ash", {})).not.toThrow();
    expect(() => checkRegion("Server", "o", undefined, POLICY)).not.toThrow();
    expect(() => checkRegion("Server", "o", {}, POLICY)).not.toThrow();
  });
});

describe("checkLabels", () => {
  it("refuses a missing key and a wrong value, naming the rule", () => {
    expect(() => checkLabels("Server", "o", { env: "prod" }, POLICY)).toThrow(
      /^policy label: Server `o` has no `team` label/,
    );
    expect(() =>
      checkLabels("Server", "o", { team: "a", env: "dev" }, POLICY),
    ).toThrow(/label `env` is `dev`; required: `prod`/);
    expect(() => checkLabels("Server", "o", undefined, POLICY)).toThrow(
      /policy label/,
    );
  });
  it("accepts matching labels and no requirement", () => {
    expect(() =>
      checkLabels("Server", "o", { team: "a", env: "prod" }, POLICY),
    ).not.toThrow();
    expect(() => checkLabels("Server", "o", undefined, {})).not.toThrow();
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
    await expect(
      runProgram(async () => {
        new orchestrator.Server("origin", {
          ...server,
          location: "ash",
          labels: { team: "x", env: "prod" },
        });
        return {};
      }),
    ).rejects.toThrow(/policy region: Server `origin` is in `ash`/);
  });

  it("Server without the required labels fails the run, naming the rule", async () => {
    withPolicy();
    await expect(
      runProgram(async () => {
        new orchestrator.Server("origin", { ...server, location: "hel1" });
        return {};
      }),
    ).rejects.toThrow(/policy label: Server `origin` has no `team` label/);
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
    expect(run.byName("origin-server").type).toBe("hcloud:index/server:Server");
  });

  it("Bucket and Postgres outside an allowed region fail the run", async () => {
    withPolicy();
    await expect(
      runProgram(async () => {
        new orchestrator.Bucket("data", {
          accountId: "a".repeat(32),
          bucket: "b",
          location: "APAC",
        });
        return {};
      }),
    ).rejects.toThrow(/policy region: Bucket `data` is in `APAC`/);
    await expect(
      runProgram(async () => {
        new orchestrator.Postgres("db", {
          apiKey: "k",
          project: "p",
          region: "aws-us-east-1",
        });
        return {};
      }),
    ).rejects.toThrow(/policy region: Postgres `db` is in `aws-us-east-1`/);
  });

  it("without a policy nothing is refused", async () => {
    delete process.env.ORCHESTRATOR_POLICY;
    const { run } = await runProgram(async () => {
      new orchestrator.Server("origin", { ...server, location: "ash" });
      return {};
    });
    expect(run.byName("origin-server").inputs).toMatchObject({
      location: "ash",
    });
  });
});
