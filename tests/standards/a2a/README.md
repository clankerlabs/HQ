# The Agent2Agent (A2A) protocol definition

The official definition of the Agent2Agent protocol, kept byte for byte:

| File        | What it is                                                                                  |
| ----------- | ------------------------------------------------------------------------------------------- |
| `a2a.proto` | The protocol buffer definition of version 1.0, as released in the tag `v1.0.1` (`AgentCard`) |

Source: `specification/a2a.proto` at the tag `v1.0.1` of https://github.com/a2aproject/A2A, fetched in December 2026.
A tag does not change once it is published.

Licence: Apache-2.0 (the project's `LICENSE`). The terms are recorded in `NOTICE`.

Use: the definition says which fields of an Agent Card are required (`field_behavior = REQUIRED`), and the
specification says a required list holds at least one entry. `apps/gateway/test/a2a-spec.mjs` reads the required
fields of `AgentCard` and the messages inside it straight from this file, and `apps/gateway/test/card.test.mjs`
holds the description gateway serves for an agent against them: the description claims no interface and no
capability, so the check refuses it, and the test says that is so.
