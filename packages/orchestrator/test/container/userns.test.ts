import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { containerPaths, podPaths } from "../../src/container/layout.ts";
import { provisionScript } from "../../src/container/single-container.ts";
import { usernsHelper, usernsOwnCall } from "../../src/container/userns.ts";
import { freshSpec } from "../helpers/specs.ts";

/**
 * `security.userns: remap`: the pod's host files are handed to the remapped root. The pod script
 * itself is pinned in egress.test.ts ("the provision script"); here the path sets, the helper and
 * the single-container script.
 */
const remap = () => freshSpec({ security: { userns: "remap" } });

describe("pod and container paths on a host that remaps user ids", () => {
  it("carry `userns: remap` from the host spec, and carry nothing on any other host", () => {
    assert.equal(podPaths(remap(), "dev-alice").userns, "remap");
    assert.equal(containerPaths(remap(), "dev-alice").userns, "remap");
    for (const spec of [
      freshSpec(),
      freshSpec({ security: { userns: "off" } }),
    ]) {
      assert.ok(!("userns" in podPaths(spec, "dev-alice")));
      assert.ok(!("userns" in containerPaths(spec, "dev-alice")));
    }
  });
});

describe("the remapping helper", () => {
  it("is empty without remapping, and a function plus a call with it", () => {
    assert.equal(usernsHelper({}, { tree: ["/d"] }), "");
    assert.equal(usernsOwnCall({}), "");
    const h = usernsHelper(
      { userns: "remap" },
      { tree: ["/a b"], entries: ["/c"] },
    );
    assert.ok(h.includes("userns_own() {"), h);
    assert.ok(h.includes(`chown -R "$USERNS_BASE:$USERNS_BASE" '/a b'`), h);
    assert.ok(h.includes(`chown "$USERNS_BASE:$USERNS_BASE" '/c'`), h);
    assert.equal(usernsOwnCall({ userns: "remap" }), "userns_own\n");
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
    assert.ok(s.includes(`chown -R "$USERNS_BASE:$USERNS_BASE" '${dir}'`), s);
    assert.ok(
      s.indexOf("\nuserns_own\n") >
        s.indexOf("cat > '" + dir + "/container.json'"),
    );
    assert.ok(s.indexOf("\nuserns_own\n") < s.indexOf(" up -d "));
    const plain = script();
    assert.ok(!plain.includes("userns_own"), plain);
    assert.ok(!plain.includes("chown"), plain);
  });
});
