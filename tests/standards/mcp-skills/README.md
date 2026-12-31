# The schema of the MCP skills extension

What this folder is: `beta/schema.json`, the JSON Schema of the Skills extension of the Model Context Protocol
(`io.modelcontextprotocol/skills`, Beta, written against base revision `2026-07-28`), which `coordinator mcp
--skills` speaks (`packages/coordinator/src/mcp/skills.ts`, served from `packages/coordinator/src/mcp/server.ts`).

- Version: the Beta revision of the extension, the `schema/beta/schema.json` file of
  <https://github.com/modelcontextprotocol/ext-skills>, unmodified, fetched in December 2026. Its `$id` names the
  Beta revision, which may change in place, so this copy is pinned by its bytes: SHA-256
  `75895cdbf0044e8286212326122b0daf731b99904b99972e449836777b7dbc57`. The normative text is that repository's
  `specification/beta/skills.mdx`.
- Licence: Apache-2.0, the same as this repository. The extension repository's own licence file applies to this
  copy.
- Used by: `apps/gateway/test/mcp-conformance.test.ts`, which starts the real server with `--skills` in this
  checkout, and checks every line it writes against the base revision's schema (`../mcp/2026-07-28/`) and each
  skills result (`skills/list`, `skills/get`) against this one, with Ajv (draft 2020-12).
- It is a schema of definitions under `$defs`, self-contained: it carries the base definitions it needs.
- To move it: replace `beta/schema.json` with the newer file, put its SHA-256 here, and run
  `node --test apps/gateway/test/mcp-conformance.test.ts`.
