import { containerPaths, podPaths } from "../../src/container/layout.js";
import { provisionScript } from "../../src/container/lifecycle.js";
import { usernsHelper, usernsOwnCall } from "../../src/container/userns.js";
import { freshSpec } from "../helpers/specs.js";

/**
 * `security.userns: remap`: the pod's host files are handed to the remapped root. The pod script
 * itself is pinned in egress.test.ts ("the provision script"); here the path sets, the helper and
 * the single-container script.
 */
const remap = () => freshSpec({ security: { userns: "remap" } });

describe("pod and container paths on a host that remaps user ids", () => {
  it("carry `userns: remap` from the host spec, and carry nothing on any other host", () => {
    expect(podPaths(remap(), "dev-alice").userns).toBe("remap");
    expect(containerPaths(remap(), "dev-alice").userns).toBe("remap");
    for (const spec of [
      freshSpec(),
      freshSpec({ security: { userns: "off" } }),
    ]) {
      expect(podPaths(spec, "dev-alice")).not.toHaveProperty("userns");
      expect(containerPaths(spec, "dev-alice")).not.toHaveProperty("userns");
    }
  });
});

describe("the remapping helper", () => {
  it("is empty without remapping, and a function plus a call with it", () => {
    expect(usernsHelper({}, { tree: ["/d"] })).toBe("");
    expect(usernsOwnCall({})).toBe("");
    const h = usernsHelper(
      { userns: "remap" },
      { tree: ["/a b"], entries: ["/c"] },
    );
    expect(h).toContain("userns_own() {");
    expect(h).toContain(`chown -R "$USERNS_BASE:$USERNS_BASE" '/a b'`);
    expect(h).toContain(`chown "$USERNS_BASE:$USERNS_BASE" '/c'`);
    expect(usernsOwnCall({ userns: "remap" })).toBe("userns_own\n");
  });
});

describe("the single-container provision script", () => {
  const script = (spec = freshSpec()) =>
    provisionScript({
      paths: containerPaths(spec, "dev-alice"),
      project: "dev-alice",
      files: {
        compose: "c: 1",
        routes: "r: 1",
        manifest: "{}",
        envFile: "A=1",
        composeEnv: "B=2",
        record: "{}",
      },
      repoUrl: "https://github.com/acme/hello",
    });

  it("hands the container's directory to the remapped root before `up`, only on a remapping host", () => {
    const s = script(remap());
    const dir = "/opt/factory/containers/dev-alice";
    expect(s).toContain(`chown -R "$USERNS_BASE:$USERNS_BASE" '${dir}'`);
    expect(s.indexOf("\nuserns_own\n")).toBeGreaterThan(
      s.indexOf("cat > '" + dir + "/container.json'"),
    );
    expect(s.indexOf("\nuserns_own\n")).toBeLessThan(s.indexOf(" up -d "));
    const plain = script();
    expect(plain).not.toContain("userns_own");
    expect(plain).not.toContain("chown");
  });
});
