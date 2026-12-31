# The Model Context Protocol schemas

The official JSON Schema of each revision of the Model Context Protocol that `coordinator mcp` (the board's tool
server, `packages/coordinator/src/mcp/server.ts`) claims, kept byte for byte:

| Directory     | File          | JSON Schema draft | What it is                                         |
| ------------- | ------------- | ----------------- | -------------------------------------------------- |
| `2025-06-18/` | `schema.json` | draft-07          | The schema of revision 2025-06-18 (definitions)    |
| `2025-11-25/` | `schema.json` | 2020-12           | The schema of revision 2025-11-25 ($defs)          |
| `2026-07-28/` | `schema.json` | 2020-12           | The schema of revision 2026-07-28 ($defs)          |

Source: the `schema/<revision>/schema.json` file of https://github.com/modelcontextprotocol/modelcontextprotocol,
fetched in December 2026. A revision's schema does not change once the revision is published.

Licence: the project's `LICENSE` says it is moving from the MIT licence to Apache-2.0. New specification
contributions are under Apache-2.0, and contributions that were not relicensed stay under MIT. The terms are
recorded in `NOTICE`.

Use: `apps/gateway/test/mcp-conformance.test.ts` starts the real server, speaks each revision to it, and checks
every line the server writes against that revision's definitions. The two older revisions are agreed with
`initialize`; `2026-07-28` has no handshake, so each request names it in `_meta`, and the server answers
`server/discover` and `subscriptions/listen` there. A revision is added to `PROTOCOL_VERSIONS` in
`packages/coordinator/src/mcp/protocol.ts` together with its schema here, and the test fails when one has no partner.
