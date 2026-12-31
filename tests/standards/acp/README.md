# The Agent Client Protocol schema

What this folder is: `schema.json`, the JSON Schema of the stable protocol (version 1) that the chat
runner (`packages/coordinator/src/agent/runner.ts`) speaks to the coding agents' adapters.

- Version: `@agentclientprotocol/sdk` 2.4.0, the version 1 schema file of that package, unmodified.
- Source: the package on the npm registry, <https://www.npmjs.com/package/@agentclientprotocol/sdk>
  (repository: <https://github.com/agentclientprotocol/typescript-sdk>).
- Licence: Apache-2.0, the same as this repository. The package's own licence file applies to this copy.
- Used by: `apps/gateway/test/acp-wire.ts`, which checks every line the runner writes and every line the
  fake adapter writes (`apps/gateway/test/fake-acp.ts`) against it, with Ajv (draft 2020-12).
  A test fails when a line breaks the schema.
- Protocol version: 1, the version the runner announces in `initialize` and requires in the answer. The
  schema has 14 kinds of session update; `SESSION_UPDATES` in `packages/coordinator/src/agent/acp.ts` accounts for each, and a test
  holds that list to this file.
- To move it: replace `schema.json` with the file of the newer package, and run
  `node --test apps/gateway/test/acp-standard.test.ts`; the test of the session update kinds names
  what a newer schema adds.
