# Recorded MCP clients

What a real MCP client sends to `coordinator mcp` (the pod's `factory-gateway mcp`) when it connects,
one JSON-RPC line per line, byte for byte as the client wrote it. `test/mcp.test.mjs` replays each file
against the real server and checks every answer against the official schema of the revision the client
named; the harness's own requests (`test/mcp-harness.mjs`) are written this repository's way, so only a
recording shows that the real client is answered.

- `claude-code.jsonl`: Claude Code 2.1.351, the version `images/features/src/claude-code/devcontainer-feature.json` pins in
  its `version` option, recorded by `claude mcp list` with the server as its one stdio MCP server
  (`claude -p` sends the same two requests). It probes with `server/discover` under revision `2026-07-28`
  (a string id) and then asks `tools/list` (id 0); it never sends `initialize`.

A bump of that `version` option re-records `claude-code.jsonl` with the new version
(`tests/base-image-pins.test.ts` fails while the two differ): put a script that copies its standard input
to a file and then into `node packages/coordinator/bin/coordinator.mjs mcp` in front of the server, run
`claude mcp list` in a trusted folder, and keep the requests the client wrote.
