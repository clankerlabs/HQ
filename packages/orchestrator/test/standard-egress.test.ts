import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { spawnSync } from "node:child_process";
import * as path from "node:path";

// eslint-disable-next-line @typescript-eslint/no-require-imports
import { egressRestart } from "../src/shared/standard-egress.ts";

/**
 * The engine's own fetches follow the standard proxy variables and the CA file: the entrypoint
 * starts Node once more with what makes Node read them, only when they are set and Node was not
 * already told.
 */
describe("the entrypoint's egress restart", () => {
  it("starts again only for a proxy or a CA file Node was not started to read", () => {
    assert.equal(egressRestart({}), null);
    const quiet = "--disable-warning=UNDICI-EHPA";
    assert.deepEqual(
      egressRestart({ HTTPS_PROXY: "http://proxy.example:3128" }),
      { NODE_USE_ENV_PROXY: "1", NODE_OPTIONS: quiet },
    );
    // The person's own options are kept: the quiet flag is added after them.
    assert.deepEqual(
      egressRestart({
        http_proxy: "http://proxy.example:3128",
        NODE_OPTIONS: "--max-old-space-size=4096",
      }),
      {
        NODE_USE_ENV_PROXY: "1",
        NODE_OPTIONS: `--max-old-space-size=4096 ${quiet}`,
      },
    );
    assert.deepEqual(egressRestart({ SSL_CERT_FILE: "/etc/ssl/ca.pem" }), {
      NODE_EXTRA_CA_CERTS: "/etc/ssl/ca.pem",
    });
    // Already read, or set on purpose either way: no second start, and never a loop.
    assert.equal(
      egressRestart({
        HTTPS_PROXY: "http://proxy.example:3128",
        NODE_USE_ENV_PROXY: "1",
        SSL_CERT_FILE: "/etc/ssl/ca.pem",
        NODE_EXTRA_CA_CERTS: "/etc/ssl/other.pem",
      }),
      null,
    );
    assert.equal(
      egressRestart({ HTTPS_PROXY: "http://p:1", NODE_USE_ENV_PROXY: "0" }),
      null,
    );
    assert.equal(egressRestart({ HTTPS_PROXY: "" }), null);
  });

  it("the restarted engine answers as the first would, its exit code passed on", () => {
    const bin = path.resolve(
      import.meta.dirname,
      "..",
      "bin",
      "orchestrator.js",
    );
    const env = {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      HTTPS_PROXY: "http://127.0.0.1:9",
      NO_PROXY: "",
    };
    const version = spawnSync(process.execPath, [bin, "version"], {
      env,
      encoding: "utf8",
    });
    assert.equal(version.status, 0);
    assert.match(version.stdout.trim(), /\d+\.\d+\.\d+/);
    assert.ok(!version.stderr.includes("UNDICI-EHPA"), version.stderr);
    const unknown = spawnSync(process.execPath, [bin, "no-such-verb"], {
      env,
      encoding: "utf8",
    });
    assert.equal(unknown.status, 2);
  });
});
