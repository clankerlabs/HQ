import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import * as https from "node:https";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { defaultWhereProbes } from "../src/where-probes.js";

/**
 * The real probes, against stand-ins on loopback: a TLS server whose certificate is its own CA, and an HTTP
 * proxy that tunnels `CONNECT` to it (or refuses, or stays silent). What a person would find on a network
 * that re-signs TLS, or allows a list of hosts, is found here in the same words.
 */

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "where-probes-"));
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
    "subjectAltName=DNS:api.test,DNS:cluster.test,IP:127.0.0.1",
  ],
  { stdio: "ignore" },
);

const probes = defaultWhereProbes({});

interface Seen {
  connect: string[];
  auth: (string | undefined)[];
}

let tlsServer: https.Server;
let plainServer: http.Server;
let proxy: http.Server;
let tlsPort = 0;
let plainPort = 0;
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

beforeAll(async () => {
  tlsServer = https.createServer(
    { key: fs.readFileSync(key), cert: fs.readFileSync(CA_FILE) },
    (req, res) => {
      res.statusCode = req.url === "/version" ? 401 : 404;
      res.end("{}");
    },
  );
  plainServer = http.createServer((_req, res) => {
    res.statusCode = 200;
    res.end("{}");
  });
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
    const upstream = track(
      net.connect(
        target.startsWith("plain.test:") ? plainPort : tlsPort,
        "127.0.0.1",
      ),
    );
    upstream.once("connect", () => {
      socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      upstream.pipe(socket);
      socket.pipe(upstream);
    });
    upstream.on("error", () => socket.destroy());
    socket.on("error", () => upstream.destroy());
  });
  [tlsPort, plainPort, proxyPort] = await Promise.all([
    listen(tlsServer),
    listen(plainServer),
    listen(proxy),
  ]);
});

afterAll(async () => {
  for (const s of sockets) s.destroy();
  await Promise.all(
    [tlsServer, plainServer, proxy].map(
      (s) => new Promise<void>((r) => s.close(() => r())),
    ),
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
    expect(
      await probes.reach("api.test", via({ caFile: CA_FILE }), 5000),
    ).toEqual({
      state: "answers",
      via: "proxy",
    });
    expect(seen.connect).toEqual(["api.test:443"]);
  });

  it("finds a CA the machine does not trust, and says so instead of answering", async () => {
    const a = await probes.reach("api.test", via(), 5000);
    expect(a).toMatchObject({ state: "untrusted" });
    expect((a as { reason: string }).reason).toMatch(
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
    expect(seen.auth).toEqual([
      `Basic ${Buffer.from("user:p@ss").toString("base64")}`,
    ]);
  });

  it("reports the proxy's refusal with its status", async () => {
    expect(await probes.reach("blocked.test", via(), 5000)).toEqual({
      state: "refused",
      status: 403,
    });
  });

  it("reports a proxy that is not there as the proxy's own failure", async () => {
    const closed = net.createServer();
    const port = await listen(closed);
    await new Promise((r) => closed.close(r));
    expect(
      await probes.reach(
        "api.test",
        { proxy: `http://127.0.0.1:${port}` },
        5000,
      ),
    ).toEqual({ state: "unreachable", reason: "the proxy: ECONNREFUSED" });
  });

  it("gives up on a proxy that says nothing, after the deadline", async () => {
    proxyMode = "silent";
    expect(await probes.reach("api.test", via(), 300)).toEqual({
      state: "timeout",
    });
  });

  it("does not take a proxy that is not HTTP for one", async () => {
    proxyMode = "garbage";
    expect(await probes.reach("api.test", via(), 2000)).toEqual({
      state: "unreachable",
      reason: "the proxy's answer is not HTTP",
    });
  });

  it("says plainly that it does not speak a SOCKS or an https proxy", async () => {
    for (const scheme of ["socks5", "https"])
      expect(
        await probes.reach(
          "api.test",
          { proxy: `${scheme}://127.0.0.1:1` },
          2000,
        ),
      ).toEqual({
        state: "unreachable",
        reason: `the proxy is ${scheme}, which the probe does not speak`,
      });
  });

  it("goes direct where NO_PROXY names the host (and finds a name that does not resolve)", async () => {
    const a = await probes.reach(
      "nothing.invalid",
      via({ noProxy: "nothing.invalid" }),
      4000,
    );
    expect(a).toEqual({ state: "unresolved" });
    expect(seen.connect).toEqual([]);
  });
});

describe("a cluster's API", () => {
  it("answers with whatever status it gives, without trusting its certificate, and sends no credential", async () => {
    expect(
      await probes.reachApi(`https://127.0.0.1:${tlsPort}`, {}, 5000),
    ).toEqual({ state: "answers", status: 401 });
  });

  it("is reached through the proxy by CONNECT to its own port", async () => {
    expect(
      await probes.reachApi("https://cluster.test:6443", via(), 5000),
    ).toEqual({ state: "answers", status: 401 });
    expect(seen.connect).toEqual(["cluster.test:6443"]);
  });

  it("speaks plain HTTP to a server that is not https", async () => {
    expect(
      await probes.reachApi(`http://127.0.0.1:${plainPort}`, {}, 5000),
    ).toEqual({ state: "answers", status: 200 });
    expect(await probes.reachApi("http://plain.test:80", via(), 5000)).toEqual({
      state: "answers",
      status: 200,
    });
  });

  it("says what stopped it: a closed port, a refusing proxy", async () => {
    const closed = net.createServer();
    const port = await listen(closed);
    await new Promise((r) => closed.close(r));
    expect(
      await probes.reachApi(`https://127.0.0.1:${port}`, {}, 3000),
    ).toEqual({ state: "unreachable", reason: "ECONNREFUSED" });
    expect(
      await probes.reachApi("https://blocked.test:6443", via(), 3000),
    ).toEqual({
      state: "unreachable",
      reason: "the proxy refused it (HTTP 403)",
    });
  });
});

describe("the files and programs", () => {
  it("reads a text file, and answers undefined for one that is not there", () => {
    expect(probes.readText(CA_FILE)).toContain("BEGIN CERTIFICATE");
    expect(probes.readText(path.join(dir, "nope"))).toBeUndefined();
  });

  it("runs a program with the given environment, and answers 127 for one that is not installed", async () => {
    const p = defaultWhereProbes({
      PATH: process.env.PATH,
      WHERE_PROBE: "seen",
    });
    expect(
      (await p.exec("sh", ["-c", 'printf %s "$WHERE_PROBE"'], 5000)).out,
    ).toBe("seen");
    expect((await p.exec("no-such-program-here", [], 5000)).code).toBe(127);
  });
});
