import {
  labelsUnderZone,
  placeholdersIn,
  renderTemplate,
  unresolvablePlaceholders,
} from "../src/template.js";

describe("placeholder grammar", () => {
  const ctx = {
    portNames: new Set(["web", "admin"]),
    allowBarePort: false,
    allowHostname: true,
  };

  it("lists placeholders in order with their argument", () => {
    expect(placeholdersIn("https://{port:web}/{user}")).toEqual([
      { kind: "port", arg: "web", raw: "{port:web}" },
      { kind: "user", raw: "{user}" },
    ]);
  });

  it("accepts the closed set and refuses everything else", () => {
    expect(
      unresolvablePlaceholders(
        "{user}-{repo}.{zone} {hostname} {port:web} {host:accountId}",
        ctx,
      ),
    ).toEqual([]);
    expect(
      unresolvablePlaceholders("{usr} {port:nope} {host:token} {port}", ctx),
    ).toEqual(["{usr}", "{port:nope}", "{host:token}", "{port}"]);
  });

  it("a bare {port} is legal only where allowed (hostnames.port)", () => {
    expect(
      unresolvablePlaceholders("{port}-{user}.{zone}", {
        ...ctx,
        allowBarePort: true,
      }),
    ).toEqual([]);
  });

  it("{hostname} is not legal inside hostnames.default itself", () => {
    expect(
      unresolvablePlaceholders("{hostname}.{zone}", {
        ...ctx,
        allowHostname: false,
      }),
    ).toEqual(["{hostname}"]);
  });

  it("renders", () => {
    expect(
      renderTemplate("{port}-{user}-{repo}.{zone}", {
        user: "a",
        repo: "r",
        zone: "z.example",
        port: "web",
      }),
    ).toBe("web-a-r.z.example");
    expect(
      renderTemplate("https://{port:web}/x", {
        user: "a",
        repo: "r",
        zone: "z",
        portHostnames: { web: "a-r.z" },
      }),
    ).toBe("https://a-r.z/x");
    expect(() =>
      renderTemplate("{port:web}", { user: "a", repo: "r", zone: "z" }),
    ).toThrow(/no port named web/);
  });
});

describe("labelsUnderZone", () => {
  it("counts labels below the zone, treating the zone as one", () => {
    expect(labelsUnderZone("dev-{user}.{zone}")).toBe(1);
    expect(labelsUnderZone("{port}-dev-{user}.{zone}")).toBe(1);
    expect(labelsUnderZone("{user}.{repo}.{zone}")).toBe(2);
    expect(labelsUnderZone("{zone}")).toBe(0);
  });
});
