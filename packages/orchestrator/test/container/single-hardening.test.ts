import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { planContainer } from "../../src/plan/plan.ts";
import { composeDocument } from "../helpers/compose.ts";
import { loadInput } from "./helpers.ts";

/**
 * A single container (no `pod:`) is as dropped as a pod's member: every
 * capability but the measured list, a process cap, and its sidecars hardened
 * like a pod's. The one named exception is the inner-Docker runtime.
 */
describe("a single container's flags", () => {
  const build = async (runtime?: string) => {
    const input = await loadInput("engineer", "alice");
    const plan = planContainer(input.manifest, input.spec, "alice", input.zone);
    const withServices = {
      ...input.manifest,
      services: {
        ...input.manifest.services,
        redis: { rest: false, exports: [] },
        s3: { buckets: ["uploads"], exports: [] },
      },
    } as unknown as typeof input.manifest;
    const doc = composeDocument({
      plan,
      manifest: withServices,
      containerDir: "/opt/factory/containers/dev-alice",
      reservedNames: ["FACTORY_S3_SECRET_ACCESS_KEY"],
      runtime,
    });
    return doc.services as Record<string, Record<string, unknown>>;
  };

  it("drops every capability but the tailnet device's and the member list, with a process cap and nothing gained", async () => {
    const app = (await build()).app!;
    assert.deepEqual(app.cap_drop, ["ALL"]);
    assert.deepEqual(
      ["NET_ADMIN", "NET_RAW", "SETUID", "SETGID"].filter(
        (x) => !(app.cap_add as unknown[]).includes(x),
      ),
      [],
    );
    for (const never of ["SYS_ADMIN", "MKNOD", "SETFCAP", "SETPCAP"])
      assert.ok(!(app.cap_add as unknown[] | undefined)?.includes(never));
    assert.equal(app.pids_limit, 4096);
    assert.deepEqual(app.security_opt, ["no-new-privileges:true"]);
    assert.equal(
      (app.environment as Record<string, string>).FACTORY_SUDO,
      "setup",
    );
    assert.deepEqual(app.devices, ["/dev/net/tun:/dev/net/tun"]);
  });

  it("hardens the redis and object-store sidecars as a pod's are", async () => {
    const services = await build();
    for (const name of ["redis", "s3", "s3-init"]) {
      assert.deepEqual([name, services[name]!.cap_drop], [name, ["ALL"]]);
      assert.deepEqual(
        [name, services[name]!.security_opt],
        [name, ["no-new-privileges:true"]],
      );
      assert.deepEqual([name, services[name]!.pids_limit], [name, 512]);
    }
  });

  it("the inner-Docker runtime is the named exception: it keeps NET_ADMIN only, as before", async () => {
    const app = (await build("sysbox-runc")).app!;
    assert.equal(app.cap_drop, undefined);
    assert.deepEqual(app.cap_add, ["NET_ADMIN"]);
    assert.equal(app.runtime, "sysbox-runc");
    assert.equal(app.pids_limit, 4096);
  });
});
