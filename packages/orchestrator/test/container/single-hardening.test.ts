import { planContainer } from "../../src/plan.js";
import { composeDocument } from "../helpers/compose.js";
import { loadInput } from "./helpers.js";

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
    expect(app.cap_drop).toEqual(["ALL"]);
    expect(app.cap_add).toEqual(
      expect.arrayContaining(["NET_ADMIN", "NET_RAW", "SETUID", "SETGID"]),
    );
    for (const never of ["SYS_ADMIN", "MKNOD", "SETFCAP", "SETPCAP"])
      expect(app.cap_add).not.toContain(never);
    expect(app.pids_limit).toBe(4096);
    expect(app.security_opt).toEqual(["no-new-privileges:true"]);
    expect((app.environment as Record<string, string>).FACTORY_SUDO).toBe(
      "setup",
    );
    expect(app.devices).toEqual(["/dev/net/tun:/dev/net/tun"]);
  });

  it("hardens the redis and object-store sidecars as a pod's are", async () => {
    const services = await build();
    for (const name of ["redis", "s3", "s3-init"]) {
      expect([name, services[name]!.cap_drop]).toEqual([name, ["ALL"]]);
      expect([name, services[name]!.security_opt]).toEqual([
        name,
        ["no-new-privileges:true"],
      ]);
      expect([name, services[name]!.pids_limit]).toEqual([name, 512]);
    }
  });

  it("the inner-Docker runtime is the named exception: it keeps NET_ADMIN only, as before", async () => {
    const app = (await build("sysbox-runc")).app!;
    expect(app.cap_drop).toBeUndefined();
    expect(app.cap_add).toEqual(["NET_ADMIN"]);
    expect(app.runtime).toBe("sysbox-runc");
    expect(app.pids_limit).toBe(4096);
  });
});
