import * as fs from "node:fs";
import * as path from "node:path";
import {
  fleetJsonSchema,
  fleetJsonSchemaText,
  FLEET_SCHEMA_ID,
  GENERATED_SCHEMAS,
  customizationsJsonSchemaText,
} from "../src/json-schema.js";
import { CUSTOMIZATIONS_SCHEMA_ID } from "../src/schema/customizations.js";

/**
 * Generated schemas stay byte-identical to their zod source definitions.
 */
const COMMITTED = path.resolve(
  __dirname,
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
    expect(fs.existsSync(COMMITTED_FLEET)).toBe(true);
    expect(fs.readFileSync(COMMITTED_FLEET, "utf8")).toBe(
      fleetJsonSchemaText(),
    );
    expect(Object.keys(GENERATED_SCHEMAS).sort()).toEqual([
      "devcontainer-customizations.v1.json",
      "factory-fleet-list.v1.json",
      "factory-fleet.v1.json",
    ]);
    // The contract of `fleet list --json` is pinned the same way: a change to it is a change here.
    expect(
      fs.readFileSync(
        path.join(path.dirname(COMMITTED), "factory-fleet-list.v1.json"),
        "utf8",
      ),
    ).toBe(GENERATED_SCHEMAS["factory-fleet-list.v1.json"]!());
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
    expect(s.$schema).toBe("https://json-schema.org/draft/2020-12/schema");
    expect(s.$id).toBe(FLEET_SCHEMA_ID);
    expect(s.type).toBe("object");
    expect(s.additionalProperties).toBe(false);
    // `host` or `hosts` (with `place`): exactly one, checked by the zod refinement, not the schema.
    expect(s.required.sort()).toEqual(["version"]);
    // `pod` is optional at the top: absent, the fleet keeps the
    // single-container shape. `agents` likewise: absent, no verb changes.
    expect(Object.keys(s.properties).sort()).toEqual([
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
    expect(s.properties.version.const).toBe(1);
    expect(s.properties.host.anyOf.map((a) => a.type)).toEqual([
      "string",
      "object",
    ]);
    expect(s.properties.repos.items.required.sort()).toEqual([
      "access",
      "ref",
      "url",
    ]);
    expect(s.properties.repos.items.additionalProperties).toBe(false);
    expect(Object.keys(s.properties.repos.items.properties).sort()).toEqual([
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
    expect(dc.default).toBe(".devcontainer/devcontainer.json");
    expect(dc.anyOf).toEqual([
      expect.objectContaining({ type: "string" }),
      { type: "boolean", const: false },
    ]);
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
    expect(pod.type).toBe("object");
    expect(pod.additionalProperties).toBe(false);
    expect(pod.required ?? []).toEqual([]);
    expect(Object.keys(pod.properties).sort()).toEqual([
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
    expect(pod.properties.siblings).toMatchObject({
      type: "boolean",
      default: true,
    });
    expect(pod.properties.hostnames.properties.default.default).toBe(
      "dev-{user}.{zone}",
    );
    expect(pod.properties.hostnames.properties.port.default).toBe(
      "{port}-dev-{user}.{zone}",
    );
    expect(pod.properties.tailscale.properties.hostname.default).toBe(
      "dev-{user}",
    );
    expect(pod.properties.default.type).toBe("string");
    // Hardening (2026-12): all three optional, closed value sets, no silent default in the file.
    expect(pod.properties.sudo.enum).toEqual([
      "full",
      "narrow",
      "setup",
      "none",
    ]);
    expect(pod.properties.tailnet.enum).toEqual(["deny", "allow"]);
    expect(pod.properties.limits.additionalProperties).toBe(false);
    expect(Object.keys(pod.properties.limits.properties).sort()).toEqual([
      "cpus",
      "memory",
      "pids",
    ]);
    const member = s.properties.repos.items.properties.pod;
    expect(member.additionalProperties).toBe(false);
    expect(member.properties.sshPort).toEqual(
      expect.objectContaining({ type: "integer", minimum: 1, maximum: 65535 }),
    );
  });
});

describe("schemas/devcontainer-customizations.v1.json (customizations.orchestrator)", () => {
  const COMMITTED_CUSTOMIZATIONS = path.join(
    path.dirname(COMMITTED),
    "devcontainer-customizations.v1.json",
  );

  it("is byte-identical to a fresh generation and carries the published $id (the URL the site serves it at)", () => {
    expect(fs.existsSync(COMMITTED_CUSTOMIZATIONS)).toBe(true);
    const text = fs.readFileSync(COMMITTED_CUSTOMIZATIONS, "utf8");
    expect(text).toBe(customizationsJsonSchemaText());
    expect((JSON.parse(text) as { $id: string }).$id).toBe(
      CUSTOMIZATIONS_SCHEMA_ID,
    );
    expect(CUSTOMIZATIONS_SCHEMA_ID).toBe(
      "https://raw.githubusercontent.com/clankerlabs/HQ/main/schemas/devcontainer-customizations.v1.json",
    );
  });
});
