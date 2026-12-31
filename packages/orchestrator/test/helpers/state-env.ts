import { after } from "node:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { tempDir } from "@clankerlabs/common/testing";

/**
 * The process environment a stage under test is given, with every folder the engine's own
 * state keeps (`infra/state.ts`: the state root, the binary's config folder and the tools it links in)
 * inside one temporary folder, removed when the test file ends. Call it ONCE, at the top of the file
 * (it registers the file's `afterAll`), and hand the result to the stage's `env`.
 *
 * A test that names a folder that does not exist (a made-up `XDG_CONFIG_HOME`) is not hermetic:
 * opening a stage makes the folders it names, so it passes for a user who may create them (root, a
 * machine that ran it before) and fails with EACCES for one who may not, and the state root it
 * shares with the user's own is written through. Nothing here is the user's or another test file's.
 */
export function hermeticStateEnv(): NodeJS.ProcessEnv {
  const root = tempDir("hq-state-env-");
  after(() => fs.rmSync(root, { recursive: true, force: true }));
  return {
    XDG_CONFIG_HOME: path.join(root, "config"),
    XDG_DATA_HOME: path.join(root, "data"),
    XDG_RUNTIME_DIR: path.join(root, "run"),
  };
}
