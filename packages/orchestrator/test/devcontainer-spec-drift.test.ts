import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { SPEC_FIELDS } from "../src/schema/customizations.ts";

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
  it("maps exactly these (devcontainer/ordinary.ts, devcontainer/read.ts)", () => {
    assert.deepEqual(byKind("accept"), [
      "appPort",
      "build",
      "capAdd",
      "containerEnv",
      "containerUser",
      "context",
      "customizations",
      "dockerComposeFile",
      "dockerFile",
      "features",
      "forwardPorts",
      "hostRequirements",
      "image",
      "initializeCommand",
      "mounts",
      "onCreateCommand",
      "portsAttributes",
      "postAttachCommand",
      "postCreateCommand",
      "postStartCommand",
      "privileged",
      "remoteEnv",
      "remoteUser",
      "runArgs",
      "runServices",
      "secrets",
      "securityOpt",
      "service",
      "updateContentCommand",
      "workspaceFolder",
    ]);
  });

  it("drops exactly these in silence: they mean nothing to a pod", () => {
    assert.deepEqual(byKind("ignore"), [
      "$schema",
      "init",
      "name",
      "otherPortsAttributes",
      "overrideCommand",
      "overrideFeatureInstallOrder",
      "shutdownAction",
      "updateRemoteUserUID",
      "userEnvProbe",
      "waitFor",
      "workspaceMount",
    ]);
  });

  it("knows no other kind: none is refused", () => {
    const all = ["accept", "ignore"].flatMap(byKind);
    assert.deepEqual(all.sort(), Object.keys(SPEC_FIELDS).sort());
  });
});
