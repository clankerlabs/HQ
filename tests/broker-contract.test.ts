/**
 * The broker capability has two implementations: the engine derives it with
 * node:crypto when it provisions a container, and gateway recomputes it with
 * WebCrypto when the container asks for a credential or a token
 * (`apps/gateway/src/broker/capability.ts`, `brokerCapability`). They share no code, so this
 * pins them to each other: the engine to four fixed vectors, and — now that
 * gateway lives in this repository — gateway's own function, EXECUTED, to
 * the same vectors and to the engine's output. The day they drift, every
 * container is refused; here it is a red test instead. gateway's own suite
 * pins the same four vectors.
 */
import { spawnSync } from "node:child_process";
import * as path from "node:path";
import { describe, it, expect } from "@jest/globals";
import {
  brokerExpiry as engineExpiry,
  brokerSecret as engine,
} from "../packages/orchestrator/src/container/broker";

const ROOT = path.resolve(__dirname, "..");

describe("the broker capability contract", () => {
  const cases: [string, string, string[], string][] = [
    [
      "s3cret",
      "github:42",
      ["o/a"],
      "a9f78b3738a7e9b395b1546ca178aab9960bdb4d208afd3f2c8b8204aaa34f0c",
    ],
    [
      "s3cret",
      "github:1",
      ["o/a", "o/b"],
      "7456d3de0ca356bb3a7660937c4863cffb9faa4b238835e0b0f05cefec29c8a7",
    ],
    [
      "another secret with spaces",
      "github:9007199254740",
      ["o/z"],
      "cbd822be7f5ab704d2ea3b193dd85dfd5b5ef5f2c1d0809c3dafd16c26d133d0",
    ],
    [
      "s3cret",
      "gitlab:x-7",
      ["some-org/repo.name"],
      "d9846ec6d43daee4755bc162d42832358154da11cf324dbc50a49f1e9499da1e",
    ],
  ];
  it.each(cases)(
    "the engine produces gateway's capability for %s as %s with %j",
    (secret, subject, repos, expected) => {
      expect(engine(secret, subject, repos)).toBe(expected);
    },
  );

  it("epoch 0 is the original construction, and a later epoch is another capability that gateway computes the same way", () => {
    const [secret, subject, repos, expected] = cases[0]!;
    expect(engine(secret, subject, repos, 0)).toBe(expected);
    const e1 = engine(secret, subject, repos, 1);
    expect(e1).not.toBe(expected);
    expect(engine(secret, subject, repos, 2)).not.toBe(e1);
    const script = `import { brokerCapability } from ${JSON.stringify(
      path.join(ROOT, "apps", "gateway", "src", "broker", "capability.ts"),
    )};
      const [secret, subject, repos] = JSON.parse(process.argv[1]);
      process.stdout.write(await brokerCapability(secret, subject, repos, 1));`;
    const r = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        script,
        JSON.stringify([secret, subject, repos]),
      ],
      { encoding: "utf8" },
    );
    expect(r.stderr).toBe("");
    expect(r.stdout).toBe(e1);
  });

  it.each(cases)(
    "gateway's own brokerCapability (run from apps/gateway/src/broker/capability.ts) agrees for %s as %s with %j",
    (secret, subject, repos, expected) => {
      const script = `import { brokerCapability } from ${JSON.stringify(
        path.join(ROOT, "apps", "gateway", "src", "broker", "capability.ts"),
      )};
        const [secret, subject, repos] = JSON.parse(process.argv[1]);
        process.stdout.write(await brokerCapability(secret, subject, repos));`;
      const r = spawnSync(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          script,
          JSON.stringify([secret, subject, repos]),
        ],
        { encoding: "utf8" },
      );
      expect(r.stderr).toBe("");
      expect(r.stdout).toBe(expected);
      expect(r.stdout).toBe(engine(secret, subject, repos));
    },
  );
  it("the expiry proof is one construction in both: fixed vectors, and gateway's own function agrees", () => {
    const vectors: [number, number, number][] = [
      [0, 1_900_000_000, 0],
      [1, 1_900_000_000, 1],
      [2, 1_999_999_999, 2],
    ];
    const seen = new Set<string>();
    for (const [epoch, expires] of vectors.map(([e, x]) => [e, x] as const)) {
      const [secret, subject, repos] = cases[1]!;
      const proof = engineExpiry(secret, subject, repos, epoch, expires);
      expect(proof).toMatch(new RegExp(`^${expires}\\.[0-9a-f]{64}$`));
      seen.add(proof);
      const script = `import { brokerExpiry } from ${JSON.stringify(
        path.join(ROOT, "apps", "gateway", "src", "broker", "capability.ts"),
      )};
        const [secret, subject, repos, epoch, expires] = JSON.parse(process.argv[1]);
        process.stdout.write(await brokerExpiry(secret, subject, repos, epoch, expires));`;
      const r = spawnSync(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          script,
          JSON.stringify([secret, subject, repos, epoch, expires]),
        ],
        { encoding: "utf8" },
      );
      expect(r.stderr).toBe("");
      expect(r.stdout).toBe(proof);
    }
    expect(seen.size).toBe(vectors.length);
    // The proof binds the person and the list, so another capability's time is not this one's.
    const [secret, subject, repos] = cases[1]!;
    expect(engineExpiry(secret, "github:2", repos, 1, 1_900_000_000)).not.toBe(
      engineExpiry(secret, subject, repos, 1, 1_900_000_000),
    );
    expect(engineExpiry(secret, subject, ["o/a"], 1, 1_900_000_000)).not.toBe(
      engineExpiry(secret, subject, repos, 1, 1_900_000_000),
    );
  });
});
