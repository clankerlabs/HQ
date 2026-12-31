import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { HostSpecSchema, registrationWaits } from "../src/schema/host.ts";
import { freshSpec } from "./helpers/specs.ts";

const withRegistration = (registration: unknown) => {
  const raw = structuredClone(freshSpec()) as unknown as {
    access: { tailscale: { registration?: unknown } };
  };
  if (registration === undefined) delete raw.access.tailscale.registration;
  else raw.access.tailscale.registration = registration;
  return HostSpecSchema.safeParse(raw);
};

const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);

describe("access.tailscale.registration", () => {
  it("defaults to eight checks with a pause that doubles from 5 s up to 30 s", () => {
    const r = withRegistration(undefined);
    assert.equal(r.success, true);
    const reg = r.data!.access.tailscale!.registration;
    assert.deepEqual(reg, { attempts: 8, delayMs: 5_000 });
    assert.deepEqual(
      registrationWaits(reg),
      [5_000, 10_000, 20_000, 30_000, 30_000, 30_000, 30_000],
    );
  });

  it("keeps a fixed pause when maxDelayMs equals delayMs", () => {
    assert.deepEqual(
      registrationWaits({ attempts: 4, delayMs: 5_000, maxDelayMs: 5_000 }),
      [5_000, 5_000, 5_000],
    );
  });

  it("never pauses longer than delayMs when that is already past the default cap", () => {
    assert.deepEqual(
      registrationWaits({ attempts: 3, delayMs: 60_000 }),
      [60_000, 60_000],
    );
  });

  it("has no pause after the last check, and none at all for one check", () => {
    assert.deepEqual(registrationWaits({ attempts: 1, delayMs: 5_000 }), []);
  });

  it("accepts a window up to 5 minutes and refuses a longer one", () => {
    assert.equal(
      withRegistration({ attempts: 12, delayMs: 5_000 }).success,
      true,
    );
    assert.ok(
      sum(registrationWaits({ attempts: 12, delayMs: 5_000 })) <= 5 * 60_000,
    );
    const long = withRegistration({ attempts: 12, delayMs: 60_000 });
    assert.equal(long.success, false);
    assert.ok(
      JSON.stringify(long.error?.issues).includes("must not exceed 5 minutes"),
    );
  });

  it("refuses a longest pause shorter than the first, and unknown keys", () => {
    const r = withRegistration({
      attempts: 4,
      delayMs: 10_000,
      maxDelayMs: 5_000,
    });
    assert.equal(r.success, false);
    assert.ok(
      JSON.stringify(r.error?.issues).includes(
        "must not be shorter than delayMs",
      ),
    );
    assert.equal(
      withRegistration({ attempts: 4, delayMs: 1_000, growth: 3 }).success,
      false,
    );
  });

  it("still reads a spec written for the fixed pause (attempts and delayMs only)", () => {
    const r = withRegistration({ attempts: 6, delayMs: 5_000 });
    assert.equal(r.success, true);
  });
});
