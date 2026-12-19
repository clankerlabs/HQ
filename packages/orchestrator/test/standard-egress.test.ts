import { spawnSync } from "node:child_process";
import * as path from "node:path";

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { egressRestart } = require("../bin/standard-egress.js") as {
  egressRestart: (
    env: Record<string, string | undefined>,
  ) => Record<string, string> | null;
};

/**
 * The engine's own fetches follow the standard proxy variables and the CA file: the entrypoint
 * starts Node once more with what makes Node read them, only when they are set and Node was not
 * already told.
 */
describe("the entrypoint's egress restart", () => {
  it("starts again only for a proxy or a CA file Node was not started to read", () => {
    expect(egressRestart({})).toBeNull();
    const quiet = "--disable-warning=UNDICI-EHPA";
    expect(egressRestart({ HTTPS_PROXY: "http://proxy.example:3128" })).toEqual(
      { NODE_USE_ENV_PROXY: "1", NODE_OPTIONS: quiet },
    );
    // The person's own options are kept: the quiet flag is added after them.
    expect(
      egressRestart({
        http_proxy: "http://proxy.example:3128",
        NODE_OPTIONS: "--max-old-space-size=4096",
      }),
    ).toEqual({
      NODE_USE_ENV_PROXY: "1",
      NODE_OPTIONS: `--max-old-space-size=4096 ${quiet}`,
    });
    expect(egressRestart({ SSL_CERT_FILE: "/etc/ssl/ca.pem" })).toEqual({
      NODE_EXTRA_CA_CERTS: "/etc/ssl/ca.pem",
    });
    // Already read, or set on purpose either way: no second start, and never a loop.
    expect(
      egressRestart({
        HTTPS_PROXY: "http://proxy.example:3128",
        NODE_USE_ENV_PROXY: "1",
        SSL_CERT_FILE: "/etc/ssl/ca.pem",
        NODE_EXTRA_CA_CERTS: "/etc/ssl/other.pem",
      }),
    ).toBeNull();
    expect(
      egressRestart({ HTTPS_PROXY: "http://p:1", NODE_USE_ENV_PROXY: "0" }),
    ).toBeNull();
    expect(egressRestart({ HTTPS_PROXY: "" })).toBeNull();
  });

  it("the restarted engine answers as the first would, its exit code passed on", () => {
    const bin = path.resolve(__dirname, "..", "bin", "orchestrator.js");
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
    expect(version.status).toBe(0);
    expect(version.stdout.trim()).toMatch(/\d+\.\d+\.\d+/);
    expect(version.stderr).not.toContain("UNDICI-EHPA");
    const unknown = spawnSync(process.execPath, [bin, "no-such-verb"], {
      env,
      encoding: "utf8",
    });
    expect(unknown.status).toBe(2);
  });
});
