import { SPEC_FIELDS } from "../src/schema/customizations.js";

/**
 * The EXACT set of top-level Dev Containers spec fields this engine
 * knows, by disposition. The spec evolves; a field added to it lands as a
 * silent "unknown, ignored" warning unless someone decides what it means
 * here. A change to this table — a new row, a moved row — is a deliberate
 * decision and shows up as a failing test, never as a silent ignore. Update
 * the lists below WITH the table and say why in the commit.
 */
const byKind = (kind: string) =>
  Object.entries(SPEC_FIELDS)
    .filter(([, d]) => d.kind === kind)
    .map(([k]) => k)
    .sort();

describe("Dev Containers spec fields (schema/customizations.ts SPEC_FIELDS)", () => {
  it("accepts exactly these (each is mapped by devcontainer/read.ts)", () => {
    expect(byKind("accept")).toEqual([
      "containerEnv",
      "containerUser",
      "customizations",
      "features",
      "forwardPorts",
      "hostRequirements",
      "image",
      "onCreateCommand",
      "portsAttributes",
      "postCreateCommand",
      "postStartCommand",
      "remoteEnv",
      "remoteUser",
      "updateContentCommand",
      "workspaceFolder",
    ]);
  });

  it("ignores exactly these (editor/tool concerns, dropped silently)", () => {
    expect(byKind("ignore")).toEqual([
      "$schema",
      "name",
      "otherPortsAttributes",
      "overrideFeatureInstallOrder",
      "updateRemoteUserUID",
    ]);
  });

  it("warns on exactly these (dropped, but said so)", () => {
    expect(byKind("warn")).toEqual(["postAttachCommand"]);
  });

  it("refuses exactly these (container-runtime knobs the prebuilt image owns, build-time fields, compose/secrets forms), each with a reason a person can act on", () => {
    expect(byKind("refuse")).toEqual([
      "appPort",
      "build",
      "capAdd",
      "dockerComposeFile",
      "init",
      "initializeCommand",
      "mounts",
      "overrideCommand",
      "privileged",
      "runArgs",
      "runServices",
      "secrets",
      "securityOpt",
      "service",
      "shutdownAction",
      "userEnvProbe",
      "waitFor",
      "workspaceMount",
    ]);
    for (const [k, d] of Object.entries(SPEC_FIELDS))
      if (d.kind === "refuse") {
        expect(d.reason.length).toBeGreaterThan(20);
        expect(d.reason).toContain(k);
      }
  });

  it("every field is in exactly one list (no fifth disposition)", () => {
    const all = ["accept", "ignore", "warn", "refuse"].flatMap(byKind);
    expect(all.sort()).toEqual(Object.keys(SPEC_FIELDS).sort());
  });
});
