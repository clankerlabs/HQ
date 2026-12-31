import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { assertParts } from "@clankerlabs/common/testing";
import {
  fleetJsonSchema,
  fleetJsonSchemaText,
  FLEET_SCHEMA_ID,
  GENERATED_SCHEMAS,
  customizationsJsonSchemaText,
} from "../src/schema/json-schema.ts";
import { CUSTOMIZATIONS_SCHEMA_ID } from "../src/schema/customizations.ts";

/**
 * Generated schemas stay byte-identical to their zod source definitions.
 */
const COMMITTED = path.resolve(
  import.meta.dirname,
  "..",
  "..",
  "..",
  "schemas",
  "factory-fleet.v1.json",
);

describe("schemas/factory-fleet.v1.json", () => {
  const COMMITTED_FLEET = path.join(
    path.dirname(COMMITTED),
    "factory-fleet.v1.json",
  );

  it("is byte-identical to a fresh generation, and gen-schema knows both files", () => {
    assert.equal(fs.existsSync(COMMITTED_FLEET), true);
    assert.equal(
      fs.readFileSync(COMMITTED_FLEET, "utf8"),
      fleetJsonSchemaText(),
    );
    assert.deepEqual(Object.keys(GENERATED_SCHEMAS).sort(), [
      "devcontainer-customizations.v1.json",
      "factory-fleet-list.v1.json",
      "factory-fleet.v1.json",
    ]);
    // The contract of `fleet list --json` is pinned the same way: a change to it is a change here.
    assert.equal(
      fs.readFileSync(
        path.join(path.dirname(COMMITTED), "factory-fleet-list.v1.json"),
        "utf8",
      ),
      GENERATED_SCHEMAS["factory-fleet-list.v1.json"]!(),
    );
  });

  it("is a closed draft 2020-12 object with its own $id, requiring version, host and repos", () => {
    const s = fleetJsonSchema() as {
      $schema: string;
      $id: string;
      type: string;
      additionalProperties: unknown;
      required: string[];
      properties: Record<string, unknown>;
    };
    assert.equal(s.$schema, "https://json-schema.org/draft/2020-12/schema");
    assert.equal(s.$id, FLEET_SCHEMA_ID);
    assert.equal(s.type, "object");
    assert.equal(s.additionalProperties, false);
    // `host` or `hosts` (with `place`): exactly one, checked by the zod refinement, not the schema.
    assert.deepEqual(s.required.sort(), ["version"]);
    // `pod` is optional at the top: absent, the fleet keeps the
    // single-container shape. `agents` likewise: absent, no verb changes.
    assert.deepEqual(Object.keys(s.properties).sort(), [
      "agentFiles",
      "agents",
      "discover",
      "host",
      "hosts",
      "integrations",
      "place",
      "pod",
      "policy",
      "repos",
      "sync",
      "version",
      "workspace",
    ]);
  });

  it("`host` is a ref string OR the inline host spec; a repo entry requires url, ref and access", () => {
    const s = fleetJsonSchema() as {
      properties: {
        version: { const: number };
        host: { anyOf: { type: string }[] };
        repos: {
          items: {
            required: string[];
            additionalProperties: unknown;
            properties: Record<string, unknown> & {
              devcontainer: { default: string; anyOf: unknown[] };
            };
          };
        };
      };
    };
    assert.equal(s.properties.version.const, 1);
    assert.deepEqual(
      s.properties.host.anyOf.map((a) => a.type),
      ["string", "object"],
    );
    assert.deepEqual(s.properties.repos.items.required.sort(), [
      "access",
      "ref",
      "url",
    ]);
    assert.equal(s.properties.repos.items.additionalProperties, false);
    assert.deepEqual(Object.keys(s.properties.repos.items.properties).sort(), [
      "access",
      "agent",
      "allow",
      "devcontainer",
      "enabled",
      "owner",
      "pod",
      "ref",
      "skills",
      "url",
    ]);
    // `devcontainer`: a path (the default) OR `false` — a workspace entry.
    const dc = s.properties.repos.items.properties.devcontainer;
    assert.equal(dc.default, ".devcontainer/devcontainer.json");
    assert.equal(dc.anyOf.length, 2);
    assertParts(dc.anyOf[0]!, { type: "string" });
    assert.deepEqual(dc.anyOf[1]!, { type: "boolean", const: false });
  });

  it("the `pod` block is closed, every field optional with the `dev-{user}` defaults spelled out, `default` a repo", () => {
    const s = fleetJsonSchema() as {
      properties: {
        pod: {
          type: string;
          additionalProperties: unknown;
          required?: string[];
          properties: {
            hostnames: {
              properties: {
                default: { default: string };
                port: { default: string };
              };
            };
            tailscale: { properties: { hostname: { default: string } } };
            default: { type: string };
            siblings: { type: string; default: boolean };
            sudo: { enum: string[] };
            tailnet: { enum: string[] };
            limits: {
              additionalProperties: unknown;
              properties: Record<string, unknown>;
            };
          };
        };
        repos: {
          items: {
            properties: {
              pod: {
                additionalProperties: unknown;
                properties: { sshPort: { type: string; minimum: number } };
              };
            };
          };
        };
      };
    };
    const pod = s.properties.pod;
    assert.equal(pod.type, "object");
    assert.equal(pod.additionalProperties, false);
    assert.deepEqual(pod.required ?? [], []);
    assert.deepEqual(Object.keys(pod.properties).sort(), [
      "default",
      "enforceBudget",
      "hostnames",
      "limits",
      "maxMembers",
      "siblings",
      "sudo",
      "tailnet",
      "tailscale",
    ]);
    // The siblings policy: on by default, spelled out.
    assertParts(pod.properties.siblings, {
      type: "boolean",
      default: true,
    });
    assert.equal(
      pod.properties.hostnames.properties.default.default,
      "dev-{user}.{zone}",
    );
    assert.equal(
      pod.properties.hostnames.properties.port.default,
      "{port}-dev-{user}.{zone}",
    );
    assert.equal(
      pod.properties.tailscale.properties.hostname.default,
      "dev-{user}",
    );
    assert.equal(pod.properties.default.type, "string");
    // Hardening (2026-12): all three optional, closed value sets, no silent default in the file.
    assert.deepEqual(pod.properties.sudo.enum, [
      "full",
      "narrow",
      "setup",
      "none",
    ]);
    assert.deepEqual(pod.properties.tailnet.enum, ["deny", "allow"]);
    assert.equal(pod.properties.limits.additionalProperties, false);
    assert.deepEqual(Object.keys(pod.properties.limits.properties).sort(), [
      "cpus",
      "memory",
      "pids",
    ]);
    const member = s.properties.repos.items.properties.pod;
    assert.equal(member.additionalProperties, false);
    assertParts(member.properties.sshPort, {
      type: "integer",
      minimum: 1,
      maximum: 65535,
    });
  });
});

describe("schemas/devcontainer-customizations.v1.json (customizations.orchestrator)", () => {
  const COMMITTED_CUSTOMIZATIONS = path.join(
    path.dirname(COMMITTED),
    "devcontainer-customizations.v1.json",
  );

  it("is byte-identical to a fresh generation and carries the published $id (the URL the site serves it at)", () => {
    assert.equal(fs.existsSync(COMMITTED_CUSTOMIZATIONS), true);
    const text = fs.readFileSync(COMMITTED_CUSTOMIZATIONS, "utf8");
    assert.equal(text, customizationsJsonSchemaText());
    assert.equal(
      (JSON.parse(text) as { $id: string }).$id,
      CUSTOMIZATIONS_SCHEMA_ID,
    );
    assert.equal(
      CUSTOMIZATIONS_SCHEMA_ID,
      "https://raw.githubusercontent.com/clankerlabs/HQ/main/schemas/devcontainer-customizations.v1.json",
    );
  });
});
