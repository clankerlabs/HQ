import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { ROOT } from "./helpers/repository.ts";

/**
 * ONE board version on three sides (docs/board.md): the server runs `@vercel/board` as an exact
 * dependency of the gateway, the coordinator client declares the version it is tested with
 * (`config.board`), and the `board-cli` Feature installs the `vb` CLI a pod's `coordinator board` hands its
 * verbs to (its `version` option's default). A bump moves all three in one commit, or the client and the
 * server speak different protocol versions.
 */
const json = (
  rel: string,
): Record<string, unknown> & {
  dependencies?: Record<string, string>;
  config?: { board?: string };
} => JSON.parse(fs.readFileSync(path.join(ROOT, rel), "utf8"));

describe("the board version is pinned once on each side, and the sides agree", () => {
  const server = json("apps/gateway/package.json").dependencies?.[
    "@vercel/board"
  ];
  const client = json("packages/coordinator/package.json").config?.board;
  const image = (
    json("images/features/src/board-cli/devcontainer-feature.json") as {
      options?: { version?: { default?: string } };
    }
  ).options?.version?.default;

  it("each is an exact version", () => {
    for (const v of [server, client, image])
      assert.match(v!, /^\d+\.\d+\.\d+$/);
  });

  it("the gateway, the client and the Feature name the same one", () => {
    assert.deepEqual(
      { server, client, image },
      {
        server,
        client: server,
        image: server,
      },
    );
  });
});
