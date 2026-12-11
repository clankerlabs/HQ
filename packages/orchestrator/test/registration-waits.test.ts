import { HostSpecSchema, registrationWaits } from "../src/schema/host.js";
import { freshSpec } from "./helpers/specs.js";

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
    expect(r.success).toBe(true);
    const reg = r.data!.access.tailscale!.registration;
    expect(reg).toEqual({ attempts: 8, delayMs: 5_000 });
    expect(registrationWaits(reg)).toEqual([
      5_000, 10_000, 20_000, 30_000, 30_000, 30_000, 30_000,
    ]);
  });

  it("keeps a fixed pause when maxDelayMs equals delayMs", () => {
    expect(
      registrationWaits({ attempts: 4, delayMs: 5_000, maxDelayMs: 5_000 }),
    ).toEqual([5_000, 5_000, 5_000]);
  });

  it("never pauses longer than delayMs when that is already past the default cap", () => {
    expect(registrationWaits({ attempts: 3, delayMs: 60_000 })).toEqual([
      60_000, 60_000,
    ]);
  });

  it("has no pause after the last check, and none at all for one check", () => {
    expect(registrationWaits({ attempts: 1, delayMs: 5_000 })).toEqual([]);
  });

  it("accepts a window up to 5 minutes and refuses a longer one", () => {
    expect(withRegistration({ attempts: 12, delayMs: 5_000 }).success).toBe(
      true,
    );
    expect(
      sum(registrationWaits({ attempts: 12, delayMs: 5_000 })),
    ).toBeLessThanOrEqual(5 * 60_000);
    const long = withRegistration({ attempts: 12, delayMs: 60_000 });
    expect(long.success).toBe(false);
    expect(JSON.stringify(long.error?.issues)).toContain(
      "must not exceed 5 minutes",
    );
  });

  it("refuses a longest pause shorter than the first, and unknown keys", () => {
    const r = withRegistration({
      attempts: 4,
      delayMs: 10_000,
      maxDelayMs: 5_000,
    });
    expect(r.success).toBe(false);
    expect(JSON.stringify(r.error?.issues)).toContain(
      "must not be shorter than delayMs",
    );
    expect(
      withRegistration({ attempts: 4, delayMs: 1_000, growth: 3 }).success,
    ).toBe(false);
  });

  it("still reads a spec written for the fixed pause (attempts and delayMs only)", () => {
    const r = withRegistration({ attempts: 6, delayMs: 5_000 });
    expect(r.success).toBe(true);
  });
});
