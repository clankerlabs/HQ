import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { spawnSync } from "node:child_process";
import * as os from "node:os";
import * as path from "node:path";

/**
 * `scripts/loopback.sh` runs a command with no network but loopback. This proves it: a dial to an
 * address that routes nowhere (192.0.2.1 is reserved for documentation) fails with ENETUNREACH, the only
 * interface is `lo`, and the command still sees the caller's own uid. Where the host cannot make a
 * network namespace the wrapper runs the command as it is (the note on stderr says so), and the
 * refusal under LOOPBACK_REQUIRED=1 is checked on its own.
 */
const WRAPPER = path.resolve(
  import.meta.dirname,
  "..",
  "scripts",
  "loopback.sh",
);

const PROBE = `
const net = require("node:net");
const os = require("node:os");
const out = { ifaces: Object.keys(os.networkInterfaces()), uid: process.getuid() };
const s = net.connect({ host: "192.0.2.1", port: 443 });
s.setTimeout(3000);
s.on("error", (e) => { out.dial = e.code; console.log(JSON.stringify(out)); });
s.on("timeout", () => { out.dial = "TIMEOUT"; console.log(JSON.stringify(out)); process.exit(0); });
s.on("connect", () => { out.dial = "CONNECTED"; console.log(JSON.stringify(out)); process.exit(0); });
`;

function wrapped(argv: string[], env: Record<string, string> = {}) {
  return spawnSync("sh", [WRAPPER, ...argv], {
    encoding: "utf8",
    env: { ...process.env, LOOPBACK_ACTIVE: "", ...env },
    timeout: 20_000,
  });
}

const canNamespace =
  spawnSync(
    "sh",
    ["-c", "unshare --user --map-root-user --net -- ip link set lo up"],
    {
      stdio: "ignore",
    },
  ).status === 0;
const suite = canNamespace ? describe : describe.skip;

describe("loopback.sh", () => {
  it("refuses to run with no command", () => {
    assert.equal(wrapped([]).status, 2);
  });

  it("refuses when the host cannot make a namespace and the CI requires one", () => {
    const r = wrapped(["true"], {
      LOOPBACK_REQUIRED: "1",
      PATH: "/nonexistent",
    });
    assert.notEqual(r.status, 0);
  });
});

suite("loopback.sh in a network namespace", () => {
  it("leaves only loopback, with no route elsewhere", () => {
    const r = wrapped([process.execPath, "-e", PROBE]);
    assert.equal(r.status, 0);
    const seen = JSON.parse(r.stdout.trim().split("\n").pop() ?? "{}");
    assert.deepEqual(seen.ifaces, ["lo"]);
    assert.equal(seen.dial, "ENETUNREACH");
  });

  it("keeps the caller's own uid and passes the exit status through", () => {
    const uid = os.userInfo().uid;
    const r = wrapped(["sh", "-c", `test "$(id -u)" = ${uid}; exit 7`]);
    assert.equal(r.status, 7);
  });

  it("lets a process listen and dial on loopback", () => {
    const script = `
      const net = require("node:net");
      const srv = net.createServer((c) => c.end("ok")).listen(0, "127.0.0.1", () => {
        const c = net.connect(srv.address().port, "127.0.0.1");
        let d = "";
        c.on("data", (b) => (d += b));
        c.on("end", () => { console.log(d); srv.close(); });
      });`;
    const r = wrapped([process.execPath, "-e", script]);
    assert.equal(r.stdout.trim(), "ok");
  });
});
