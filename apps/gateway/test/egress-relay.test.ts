// The gateway behind the machine's own proxy (src/server/egress-relay.ts): workerd has no proxy setting, so with
// HTTPS_PROXY named the server's outbound service is a relay that tunnels through it. The end-to-end test
// runs the real server (`gateway-server serve`, in workerd) with a proxy that only tunnels, and a GitHub
// that answers over TLS with a certificate authority of its own, named by NODE_EXTRA_CA_CERTS the way a
// machine with an inspecting proxy names its own.
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { readFileSync, rmSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { tempDir, waitFor } from "@clankerlabs/common/testing";
import { listen } from "@clankerlabs/common/testing";
import {
  bypassesProxy,
  isLocalTarget,
  parseProxy,
  startEgressRelay,
} from "../src/server/egress-relay.ts";
import { renderConfig } from "../src/server/workerd-config.ts";
import { waitForServer } from "../src/server/serve.ts";
import { SERVER_CLI, fakeGithub, freePort } from "./helpers.ts";

const HOST = "api.github.test";

test("the proxy URL is parsed without ever printing it; a socks proxy is refused", () => {
  assert.deepEqual(parseProxy("http://u:p%40ss@127.0.0.1:3128"), {
    tls: false,
    host: "127.0.0.1",
    port: 3128,
    auth: `Basic ${Buffer.from("u:p@ss").toString("base64")}`,
  });
  assert.equal(parseProxy("https://proxy.corp").port, 443);
  assert.throws(
    () => parseProxy("socks5://127.0.0.1:1080"),
    (e: Error) =>
      /http:\/\/ or https:\/\/ proxies only/.test(e.message) &&
      !e.message.includes("1080"),
  );
  assert.throws(
    () => parseProxy("http://u:s3cret-LEAK@"),
    (e: Error) => !e.message.includes("s3cret-LEAK"),
  );
});

test("NO_PROXY names are matched as exact names, suffixes and `*`", () => {
  assert.equal(
    bypassesProxy("localhost,.corp.example", "api.corp.example"),
    true,
  );
  assert.equal(bypassesProxy("localhost,.corp.example", "corp.example"), true);
  assert.equal(bypassesProxy("*.corp.example", "x.corp.example"), true);
  assert.equal(bypassesProxy("localhost", "api.github.com"), false);
  assert.equal(bypassesProxy("*", "api.github.com"), true);
  assert.equal(bypassesProxy("", "api.github.com"), false);
});

test("local targets are the ones workerd's `public` network refuses, where a literal shows them", () => {
  for (const h of [
    "localhost",
    "a.localhost",
    "127.0.0.1",
    "10.1.2.3",
    "172.20.0.5",
    "192.168.0.9",
    "169.254.169.254",
    "100.100.1.1",
    "::1",
    "fd00::1",
    "[fe80::1]",
  ])
    assert.equal(isLocalTarget(h), true, h);
  for (const h of ["api.github.com", "140.82.112.3", "172.32.0.1"])
    assert.equal(isLocalTarget(h), false, h);
});

test("the config sends outbound to the relay's socket, and is what it was without one", () => {
  const base = { objectsDir: "/data/objects", auth: "open" };
  assert.ok(!renderConfig(base).includes("external"));
  const withRelay = renderConfig({
    ...base,
    egress: { socketPath: "/data/egress-relay.sock" },
  });
  assert.match(
    withRelay,
    /\(name = "internet", external = \(address = "unix:\/data\/egress-relay\.sock", http = \(style = proxy\)\)\)/,
  );
  assert.ok(!withRelay.includes("network = (allow"));
});

test("a tunnel reset during the TLS handshake is opened once more, and only once", async () => {
  const folder = tempDir("cb-reset-");
  const socketPath = path.join(folder, "relay.sock");
  let tunnels = 0;
  const resetting = http.createServer();
  resetting.on("connect", (_req, client) => {
    tunnels += 1;
    client.once("data", () => client.destroy());
    client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
  });
  await listen(resetting);
  const relay = startEgressRelay({
    socketPath,
    proxy: `http://127.0.0.1:${(resetting.address()! as { port?: number }).port}`,
    log: () => {},
  });
  await new Promise((r) => relay.server.once("listening", r));
  const status = await new Promise<number | undefined>((resolve, reject) => {
    const req = http.request(
      { socketPath, path: `https://${HOST}/user`, agent: false },
      (res) => {
        res.resume();
        resolve(res.statusCode);
      },
    );
    req.once("error", reject);
    req.end();
  });
  relay.close();
  resetting.close();
  rmSync(folder, { recursive: true, force: true });
  assert.equal(status, 502);
  assert.equal(tunnels, 2);
});

// ── end to end ───────────────────────────────────────────────────────────────

let dir: string;
let gh: Awaited<ReturnType<typeof fakeGithub>>;
let origin: https.Server;
let proxy: http.Server;
let server: ReturnType<typeof spawn>;
const tunnelled: string[] = [];
let caPath: string;
let log = "";
let port: number;

function certificate() {
  const key = path.join(dir, "origin.key");
  const crt = path.join(dir, "origin.crt");
  const r = spawnSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-keyout",
      key,
      "-out",
      crt,
      "-days",
      "2",
      "-subj",
      `/CN=${HOST}`,
      "-addext",
      `subjectAltName=DNS:${HOST}`,
    ],
    { encoding: "utf8" },
  );
  assert.equal(r.status, 0, r.stderr);
  return { key: readFileSync(key), cert: readFileSync(crt), crt };
}

before(async () => {
  dir = tempDir("cb-relay-");
  gh = await fakeGithub({
    users: { ghp_octo: { login: "OctoCat", id: 1001 } },
  });
  const tls = certificate();
  caPath = tls.crt;
  // GitHub, over TLS, with a certificate no system root signs: the fake answers by calling the plain one.
  origin = https.createServer({ key: tls.key, cert: tls.cert }, (req, res) => {
    const { host: _host, ...headers } = req.headers;
    const up = http.request(
      gh.url + req.url,
      { method: req.method, headers },
      (r) => {
        res.writeHead(r.statusCode!, r.headers);
        r.pipe(res);
      },
    );
    req.pipe(up);
  });
  origin.on(
    "tlsClientError",
    (e: NodeJS.ErrnoException) =>
      (log += `origin: a client's handshake failed: ${e.code ?? ""} ${e.message}\n`),
  );
  origin.on(
    "clientError",
    (e: NodeJS.ErrnoException) =>
      (log += `origin: a client failed: ${e.code ?? ""} ${e.message}\n`),
  );
  await listen(origin);
  // The machine's proxy: it only tunnels (CONNECT), and takes every host to the fake.
  proxy = http.createServer((_req, res) => res.writeHead(405).end());
  proxy.on("connect", (req, client, head) => {
    tunnelled.push(req.url!);
    const up = net.connect(
      (origin.address() as AddressInfo).port,
      "127.0.0.1",
      () => {
        client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        up.write(head);
        up.pipe(client);
        client.pipe(up);
      },
    );
    up.on("error", (e: NodeJS.ErrnoException) => {
      log += `proxy: the tunnel to the origin failed: ${e.code ?? ""} ${e.message}\n`;
      client.destroy();
    });
    client.on("error", () => up.destroy());
  });
  await listen(proxy);
  port = await freePort();
  const url = `http://127.0.0.1:${port}`;
  server = spawn(
    process.execPath,
    [
      SERVER_CLI,
      "serve",
      "--port",
      String(port),
      "--data",
      path.join(dir, "data"),
    ],
    {
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        HTTPS_PROXY: `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`,
        NO_PROXY: "",
        NODE_EXTRA_CA_CERTS: caPath,
        GATEWAY_GITHUB_API: `https://${HOST}`,
        GATEWAY_GITHUB_URL: `https://${HOST}`,
        GATEWAY_GITHUB_USERS: "octocat",
        GATEWAY_OPEN_RATE_SCALE: "1000",
      },
    },
  );
  server.stdout!.on("data", (d) => (log += d));
  server.stderr!.on("data", (d) => (log += d));
  await waitForServer(url, { child: server });
});

after(async () => {
  if (server && server.exitCode === null) {
    server.kill("SIGTERM");
    await new Promise((r) => server.once("exit", r));
  }
  proxy?.close();
  origin?.close();
  await gh?.close();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

test("the gateway reaches GitHub through the proxy only: a tunnel to the host, TLS inside it against the machine's CA", async () => {
  const r = await fetch(`http://127.0.0.1:${port}/auth/token`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ github_token: "ghp_octo" }),
  });
  assert.equal(r.status, 201, `${log}\n${r.status} ${await r.clone().text()}`);
  const body = await r.text().then(JSON.parse);
  assert.ok(body.token);
  assert.deepEqual([...new Set(tunnelled)], [`${HOST}:443`]);
  assert.ok(
    gh.calls.some((c) => c.url === "/user" && c.auth === "Bearer ghp_octo"),
    "GitHub saw the call",
  );
  assert.ok(!log.includes("ghp_octo"), "a token is never in the server's log");
});

test("with the proxy gone the call fails, and never goes direct", async () => {
  const before = tunnelled.length;
  proxy!.close();
  proxy!.closeAllConnections?.();
  await new Promise((r) => setTimeout(r, 100));
  const r = await fetch(`http://127.0.0.1:${port}/auth/token`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ github_token: "ghp_octo" }),
  });
  assert.notEqual(r.status, 201);
  assert.equal(tunnelled.length, before);
  await waitFor(() => /egress relay/.test(log), {
    timeoutMs: 5000,
    what: "the relay logs the failure",
  });
});
