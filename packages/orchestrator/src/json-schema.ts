import { z } from "zod";
import { FleetSchema } from "./schema/fleet.js";
import { schemaId } from "./replica.js";
import {
  HqCustomizationsSchema,
  CUSTOMIZATIONS_SCHEMA_ID,
} from "./schema/customizations.js";
import { FleetListSchema } from "./schema/fleet-list.js";
import {
  FLEET_FILE,
  FLEET_LIST_SCHEMA_FILE,
  FLEET_SCHEMA_FILE,
} from "./fleet/fleet-file.js";

/**
 * The fleet and devcontainer customization schemas are generated from their
 * zod schemas — never edited. Tests fail when committed schemas differ.
 */

/** A zod schema as a JSON Schema document with this repository's header (`$id`, title, description). */
function generateSchema(
  schema: z.ZodType,
  io: "input" | "output",
  header: { $id: string; title: string; description: string },
): Record<string, unknown> {
  const generated = z.toJSONSchema(schema, {
    target: "draft-2020-12",
    io,
    unrepresentable: "throw",
  }) as Record<string, unknown>;
  return {
    $schema: generated.$schema,
    ...header,
    ...Object.fromEntries(
      Object.entries(generated).filter(([k]) => k !== "$schema"),
    ),
  };
}

const asText = (doc: Record<string, unknown>): string =>
  `${JSON.stringify(doc, null, 2)}\n`;

/** The fleet file (`version: 1`, `schema/fleet.ts`). */
export const FLEET_SCHEMA_ID = schemaId(FLEET_SCHEMA_FILE);

export function fleetJsonSchema(): Record<string, unknown> {
  return generateSchema(FleetSchema, "input", {
    $id: FLEET_SCHEMA_ID,
    title: `${FLEET_FILE} (fleet)`,
    description:
      "CLANKER.NET fleet file: the host plus the repositories whose developer containers it runs, each read from its own devcontainer.json at a pinned ref. Generated from packages/orchestrator/src/schema/fleet.ts — do not edit; run `pnpm run schema:generate` in packages/orchestrator.",
  });
}

export function fleetJsonSchemaText(): string {
  return asText(fleetJsonSchema());
}

/**
 * `customizations.orchestrator` inside a repo's devcontainer.json
 * (`schema/customizations.ts`) — `schemas/devcontainer-customizations.v1.json`,
 * published at its own `$id` by the site so an editor can validate the
 * block (`customizations.orchestrator.$schema`); the upstream devcontainer
 * schema leaves `customizations.*` free-form.
 */
export function customizationsJsonSchema(): Record<string, unknown> {
  return generateSchema(HqCustomizationsSchema, "input", {
    $id: CUSTOMIZATIONS_SCHEMA_ID,
    title: "customizations.orchestrator (devcontainer.json)",
    description:
      "CLANKER.NET's block inside a repo's .devcontainer/devcontainer.json: what the Dev Containers spec cannot express (public hostnames, per-port routing, secret names, templates, best-effort commands, the Procfile, image-provided Postgres, sync/teardown policy, coordination). Reference it from `customizations.orchestrator.$schema`. Generated from packages/orchestrator/src/schema/customizations.ts — do not edit; run `pnpm run schema:generate` in packages/orchestrator.",
  });
}

export function customizationsJsonSchemaText(): string {
  return asText(customizationsJsonSchema());
}

/** What `fleet list --json` prints (`schema/fleet-list.ts`). */
const FLEET_LIST_SCHEMA_ID = schemaId(FLEET_LIST_SCHEMA_FILE);

function fleetListJsonSchemaText(): string {
  return asText(
    generateSchema(FleetListSchema, "output", {
      $id: FLEET_LIST_SCHEMA_ID,
      title: `${FLEET_FILE} (fleet list --json)`,
      description:
        "The output of `orchestrator fleet list --json`: the HQ, where its checkouts are, and each repository. Generated from packages/orchestrator/src/schema/fleet-list.ts — do not edit; run `pnpm run schema:generate` in packages/orchestrator.",
    }),
  );
}

/** Every generated file under `schemas/`, by basename — what `scripts/gen-schema.ts` writes and checks. */
export const GENERATED_SCHEMAS: Record<string, () => string> = {
  [FLEET_SCHEMA_FILE]: fleetJsonSchemaText,
  [FLEET_LIST_SCHEMA_FILE]: fleetListJsonSchemaText,
  "devcontainer-customizations.v1.json": customizationsJsonSchemaText,
};
