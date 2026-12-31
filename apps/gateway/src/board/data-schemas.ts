// The schemas of the data a message may carry: the ones every board has, and the ones a board registered, each version for good.
import type { Identity, SchemaView } from "@vercel/board";
import {
  BUILT_IN_SCHEMAS,
  canonical,
  checkDefinition,
  parseSchemaId,
} from "@vercel/board/schemas";
import type { Store } from "./store.ts";
import { badRequest, conflict, forbidden, notFound } from "./support.ts";
import type { Input } from "./types.ts";

const VERSIONS_MAX = 500;
const NAME = /^[a-z][a-z0-9._-]{0,79}$/;
const BUILT_IN: readonly SchemaView[] = BUILT_IN_SCHEMAS.map((schema) => ({
  id: `${schema.name}@${schema.version}`,
  ...schema,
  builtIn: true,
  by: null,
  at: null,
}));

interface Row {
  readonly name: string;
  readonly version: number;
  readonly description: string | null;
  readonly schema: string;
  readonly by: string;
  readonly at: number;
}

export function createDataSchemas(store: Store, now: () => number) {
  const registered = (): SchemaView[] =>
    store
      .rows<Row>(
        'select name, version, description, schema, by_actor as "by", at from board_schemas order by name, version',
      )
      .map((row) => ({
        ...row,
        id: `${row.name}@${row.version}`,
        schema: JSON.parse(row.schema) as SchemaView["schema"],
        builtIn: false,
        at: new Date(row.at).toISOString(),
      }));
  const find = (id: string): SchemaView | undefined =>
    [...BUILT_IN, ...registered()].find((schema) => schema.id === id);
  return {
    list: () => [...BUILT_IN, ...registered()],
    get(id: string): SchemaView {
      if (!parseSchemaId(id))
        throw badRequest(
          `${id} doesn't name a schema: one is name@version, like sandbox@1`,
          "invalid_schema_id",
        );
      const found = find(id);
      if (!found) throw notFound(`schema not found: ${id}`, "schema_not_found");
      return found;
    },
    /** Registers a version. The same one again is that one; another definition under its id is refused. */
    register(
      { principal, actor }: Identity,
      {
        name,
        version,
        description = null,
        schema,
      }: Omit<Input<"createSchema">, "description"> & {
        readonly description?: string | null;
      },
    ): { schema: SchemaView; created: boolean } {
      if (!principal.access.at("manage", "*"))
        throw forbidden(
          "this token can't register schemas: it needs manage at *",
        );
      if (!NAME.test(name))
        throw badRequest(
          "name: a schema name is up to 80 lowercase letters, numbers, and ._-, starting with a letter",
        );
      if (version > 99_999)
        throw badRequest("version: a schema version is at most 99,999");
      if ((description?.length ?? 0) > 2000)
        throw badRequest(
          "description: a schema description is at most 2,000 characters",
        );
      if (BUILT_IN.some((builtIn) => builtIn.name === name))
        throw conflict(
          "reserved_schema",
          `${name} is a built-in schema: register yours under another name`,
        );
      const problem = checkDefinition(schema);
      if (problem !== null) throw badRequest(problem, "invalid_schema");
      const id = `${name}@${version}`;
      return store.transaction(() => {
        const existing = find(id);
        if (existing) {
          const differs =
            canonical(existing.schema) !== canonical(schema)
              ? "definition"
              : existing.description !== description
                ? "description"
                : null;
          if (differs !== null)
            throw conflict(
              "schema_immutable",
              `${id} is registered with another ${differs}, and a version never changes: register a new version`,
            );
          return { schema: existing, created: false };
        }
        if (registered().length >= VERSIONS_MAX)
          throw badRequest(
            `a board registers at most ${VERSIONS_MAX} schema versions`,
            "too_many_schemas",
          );
        const at = now();
        store.rows(
          "insert into board_schemas (name, version, description, schema, by_actor, at) values (?, ?, ?, ?, ?, ?)",
          name,
          version,
          description,
          JSON.stringify(schema),
          actor.id,
          at,
        );
        return {
          schema: {
            id,
            name,
            version,
            description,
            schema,
            builtIn: false,
            by: actor.id,
            at: new Date(at).toISOString(),
          },
          created: true,
        };
      });
    },
  };
}
