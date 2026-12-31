import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import * as https from "node:https";
import * as net from "node:net";
import * as path from "node:path";
import { tempDir, assertParts } from "@clankerlabs/common/testing";
import { defaultWhereProbes } from "../src/where/where-probes.ts";

/**
 * The real probes, against stand-ins on loopback: a TLS server whose certificate is its own CA, and an HTTP
 * proxy that tunnels `CONNECT` to it (or refuses, or stays silent). What a person would find on a network
 * that re-signs TLS, or allows a list of hosts, is found here in the same words.
 */

const dir = tempDir("where-probes-");
const CA_FILE = path.join(dir, "ca.pem");
const key = path.join(dir, "key.pem");

execFileSync(
  "openssl",
  [
    "req",
    "-x509",
    "-newkey",
    "rsa:2048",
    "-nodes",
    "-days",
    "1",
    "-keyout",
    key,
    "-out",
    CA_FILE,
    "-subj",
    "/CN=api.test",
    "-addext",
    "subjectAltName=DNS:api.test,IP:127.0.0.1",
  ],
  { stdio: "ignore" },
);

const probes = defaultWhereProbes({});

interface Seen {
  connect: string[];
  auth: (string | undefined)[];
}

let tlsServer: https.Server;
let proxy: http.Server;
let tlsPort = 0;
let proxyPort = 0;
const seen: Seen = { connect: [], auth: [] };
let proxyMode: "tunnel" | "silent" | "garbage" = "tunnel";

/** Every socket a stand-in accepted or opened, so the suite can end (a tunnel is not an HTTP connection the server tracks). */
const sockets = new Set<net.Socket>();
const track = (s: net.Socket): net.Socket => {
  sockets.add(s);
  s.once("close", () => sockets.delete(s));
  return s;
};

const listen = (s: net.Server): Promise<number> => {
  s.on("connection", track);
  return new Promise((resolve) =>
    s.listen(0, "127.0.0.1", () =>
      resolve((s.address() as net.AddressInfo).port),
    ),
  );
};

before(async () => {
  tlsServer = https.createServer(
    { key: fs.readFileSync(key), cert: fs.readFileSync(CA_FILE) },
    (_req, res) => res.end("{}"),
  );
  proxy = http.createServer();
  proxy.on("connect", (req, socket) => {
    seen.connect.push(req.url ?? "");
    seen.auth.push(req.headers["proxy-authorization"]);
    if (proxyMode === "silent") return;
    if (proxyMode === "garbage") {
      socket.write("SSH-2.0-not-a-proxy\r\n\r\n");
      return;
    }
    const target = req.url ?? "";
    if (target.startsWith("blocked.test:")) {
      socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
      return;
    }
    const upstream = track(net.connect(tlsPort, "127.0.0.1"));
    upstream.once("connect", () => {
      socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      upstream.pipe(socket);
      socket.pipe(upstream);
    });
    upstream.on("error", () => socket.destroy());
    socket.on("error", () => upstream.destroy());
  });
  [tlsPort, proxyPort] = await Promise.all([listen(tlsServer), listen(proxy)]);
});

after(async () => {
  for (const s of sockets) s.destroy();
  await Promise.all(
    [tlsServer, proxy].map((s) => new Promise<void>((r) => s.close(() => r()))),
  );
  fs.rmSync(dir, { recursive: true, force: true });
});

beforeEach(() => {
  seen.connect = [];
  seen.auth = [];
  proxyMode = "tunnel";
});

const via = (extra: object = {}) => ({
  proxy: `http://127.0.0.1:${proxyPort}`,
  ...extra,
});

describe("a host, asked through a proxy", () => {
  it("answers through a proxy that re-signs with a CA the machine was given", async () => {
    assert.deepEqual(
      await probes.reach("api.test", via({ caFile: CA_FILE }), 5000),
      {
        state: "answers",
        via: "proxy",
      },
    );
    assert.deepEqual(seen.connect, ["api.test:443"]);
  });

  it("finds a CA the machine does not trust, and says so instead of answering", async () => {
    const a = await probes.reach("api.test", via(), 5000);
    assertParts(a, { state: "untrusted" });
    assert.match(
      (a as { reason: string }).reason,
      /SELF_SIGNED|UNABLE_TO_VERIFY/,
    );
  });

  it("carries the proxy's own credentials in the CONNECT, and nowhere else", async () => {
    await probes.reach(
      "api.test",
      {
        proxy: `http://user:p%40ss@127.0.0.1:${proxyPort}`,
        caFile: CA_FILE,
      },
      5000,
    );
    assert.deepEqual(seen.auth, [
      `Basic ${Buffer.from("user:p@ss").toString("base64")}`,
    ]);
  });

  it("reports the proxy's refusal with its status", async () => {
    assert.deepEqual(await probes.reach("blocked.test", via(), 5000), {
      state: "refused",
      status: 403,
    });
  });

  it("reports a proxy that is not there as the proxy's own failure", async () => {
    const closed = net.createServer();
    const port = await listen(closed);
    await new Promise((r) => closed.close(r));
    assert.deepEqual(
      await probes.reach(
        "api.test",
        { proxy: `http://127.0.0.1:${port}` },
        5000,
      ),
      { state: "unreachable", reason: "the proxy: ECONNREFUSED" },
    );
  });

  it("gives up on a proxy that says nothing, after the deadline", async () => {
    proxyMode = "silent";
    assert.deepEqual(await probes.reach("api.test", via(), 300), {
      state: "timeout",
    });
  });

  it("does not take a proxy that is not HTTP for one", async () => {
    proxyMode = "garbage";
    assert.deepEqual(await probes.reach("api.test", via(), 2000), {
      state: "unreachable",
      reason: "the proxy's answer is not HTTP",
    });
  });

  it("says plainly that it does not speak a SOCKS or an https proxy", async () => {
    for (const scheme of ["socks5", "https"])
      assert.deepEqual(
        await probes.reach(
          "api.test",
          { proxy: `${scheme}://127.0.0.1:1` },
          2000,
        ),
        {
          state: "unreachable",
          reason: `the proxy is ${scheme}, which the probe does not speak`,
        },
      );
  });

  it("goes direct where NO_PROXY names the host (and finds a name that does not resolve)", async () => {
    const a = await probes.reach(
      "nothing.invalid",
      via({ noProxy: "nothing.invalid" }),
      4000,
    );
    assert.deepEqual(a, { state: "unresolved" });
    assert.deepEqual(seen.connect, []);
  });
});

describe("the files and programs", () => {
  it("reads a text file, and answers undefined for one that is not there", () => {
    assert.ok(probes.readText(CA_FILE)?.includes("BEGIN CERTIFICATE"));
    assert.equal(probes.readText(path.join(dir, "nope")), undefined);
  });

  it("runs a program with the given environment, and answers 127 for one that is not installed", async () => {
    const p = defaultWhereProbes({
      PATH: process.env.PATH,
      WHERE_PROBE: "seen",
    });
    assert.equal(
      (await p.exec("sh", ["-c", 'printf %s "$WHERE_PROBE"'], 5000)).out,
      "seen",
    );
    assert.equal((await p.exec("no-such-program-here", [], 5000)).code, 127);
  });
});
