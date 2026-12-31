import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  labelsUnderZone,
  placeholdersIn,
  renderTemplate,
  unresolvablePlaceholders,
} from "../src/schema/template.ts";

describe("placeholder grammar", () => {
  const ctx = {
    portNames: new Set(["web", "admin"]),
    allowBarePort: false,
    allowHostname: true,
  };

  it("lists placeholders in order with their argument", () => {
    assert.deepEqual(placeholdersIn("https://{port:web}/{user}"), [
      { kind: "port", arg: "web", raw: "{port:web}" },
      { kind: "user", raw: "{user}" },
    ]);
  });

  it("accepts the closed set and refuses everything else", () => {
    assert.deepEqual(
      unresolvablePlaceholders(
        "{user}-{repo}.{zone} {hostname} {port:web} {host:accountId}",
        ctx,
      ),
      [],
    );
    assert.deepEqual(
      unresolvablePlaceholders("{usr} {port:nope} {host:token} {port}", ctx),
      ["{usr}", "{port:nope}", "{host:token}", "{port}"],
    );
  });

  it("a bare {port} is legal only where allowed (hostnames.port)", () => {
    assert.deepEqual(
      unresolvablePlaceholders("{port}-{user}.{zone}", {
        ...ctx,
        allowBarePort: true,
      }),
      [],
    );
  });

  it("{hostname} is not legal inside hostnames.default itself", () => {
    assert.deepEqual(
      unresolvablePlaceholders("{hostname}.{zone}", {
        ...ctx,
        allowHostname: false,
      }),
      ["{hostname}"],
    );
  });

  it("renders", () => {
    assert.equal(
      renderTemplate("{port}-{user}-{repo}.{zone}", {
        user: "a",
        repo: "r",
        zone: "z.example",
        port: "web",
      }),
      "web-a-r.z.example",
    );
    assert.equal(
      renderTemplate("https://{port:web}/x", {
        user: "a",
        repo: "r",
        zone: "z",
        portHostnames: { web: "a-r.z" },
      }),
      "https://a-r.z/x",
    );
    assert.throws(
      () => renderTemplate("{port:web}", { user: "a", repo: "r", zone: "z" }),
      { message: /no port named web/ },
    );
  });
});

describe("labelsUnderZone", () => {
  it("counts labels below the zone, treating the zone as one", () => {
    assert.equal(labelsUnderZone("dev-{user}.{zone}"), 1);
    assert.equal(labelsUnderZone("{port}-dev-{user}.{zone}"), 1);
    assert.equal(labelsUnderZone("{user}.{repo}.{zone}"), 2);
    assert.equal(labelsUnderZone("{zone}"), 0);
  });
});
