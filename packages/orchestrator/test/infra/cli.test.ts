import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { tempDir } from "@clankerlabs/common/testing";
import { cliHome, resolveCli } from "../../src/infra/cli.ts";

/** A `curl` that writes `body` to the file it is asked for, before the machine's own tools on the path. */
function machine(body: string): NodeJS.ProcessEnv {
  const dir = tempDir("cli-");
  const bin = path.join(dir, "bin");
  fs.mkdirSync(bin);
  fs.writeFileSync(
    path.join(bin, "curl"),
    `#!/bin/sh\necho "$@" >> "${dir}/asked"\nwhile [ "$1" != "-o" ]; do shift; done\nprintf '%s' '${body}' > "$2"\n`,
    { mode: 0o755 },
  );
  return {
    PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}`,
    XDG_CACHE_HOME: path.join(dir, "cache"),
    DIR: dir,
  };
}

describe("the infrastructure program", () => {
  it("is refused, and nothing of it kept, when it is not the pinned one", () => {
    const env = machine("something else");
    assert.throws(() => resolveCli(env), {
      message:
        /is not the one this engine pins: got sha256:[0-9a-f]{64}, expected sha256:/,
    });
    assert.deepEqual(fs.readdirSync(cliHome(env)), []);
    assert.ok(
      fs
        .readFileSync(path.join(env.DIR!, "asked"), "utf8")
        .includes("https://github.com/pulumi/pulumi/releases/download/v"),
    );
  });

  it("is not fetched again on a machine that holds it", () => {
    const env = machine("");
    assert.throws(() => resolveCli(env));
    const version = /releases\/download\/(v[\d.]+)\//.exec(
      fs.readFileSync(path.join(env.DIR!, "asked"), "utf8"),
    )![1]!;
    const held = path.join(cliHome(env), version, "pulumi", "pulumi");
    fs.mkdirSync(path.dirname(held), { recursive: true });
    fs.writeFileSync(held, "");
    assert.equal(resolveCli(env), held);
  });

  it("is kept in the user's cache, and a relative cache folder is not used", () => {
    assert.equal(cliHome({ XDG_CACHE_HOME: "/c" }), "/c/hq/infra");
    assert.equal(
      cliHome({ XDG_CACHE_HOME: "c" }),
      path.join(os.homedir(), ".cache/hq/infra"),
    );
  });
});
