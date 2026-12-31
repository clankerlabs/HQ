import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { tempDir } from "@clankerlabs/common/testing";
import {
  EGRESS_CONFIG_MOUNT,
  EGRESS_IMAGE,
  EGRESS_MANAGEMENT_KEY_ENV,
  podEgress,
  renderProxyConfig,
} from "../../src/container/egress.ts";

/**
 * The pod's proxy, the real image, refusing what a pod must never reach: cloud metadata and the
 * private networks, by a name that resolves there and by the literal address. It needs Docker and
 * the pinned image (pulled when absent), so it is in the network lane (`*.net.test.ts`,
 * `pnpm run test:net`); with no Docker it says so and checks nothing.
 *
 * Behind a proxy of the machine's, the same proxy dials an allowed name through it: the variables
 * the engine's env file gives it (`HTTPS_PROXY`) are all it takes, and the machine's proxy is the
 * one address the deny list lets through.
 *
 * The pod's own network is an internal one of its own here (nothing leaves the machine): the proxy
 * at .2, a web server at .10, and names pinned in the proxy's resolver (`--add-host`) the way a
 * hostile DNS answer would pin them.
 */
const docker = (args: string[], input?: string) =>
  spawnSync("docker", args, { encoding: "utf8", input, timeout: 120_000 });

const haveDocker =
  docker(["version", "--format", "{{.Server.Version}}"]).status === 0;
const dockerIt = haveDocker ? it : it.skip;
if (!haveDocker)
  console.warn(
    "egress-deny: no Docker here, the pod proxy's refusals were not run",
  );

const SUBNET = "172.31.251.0/24";
const PROXY_IP = "172.31.251.2";
const WEB_IP = "172.31.251.10";
const BUSYBOX = "mirror.gcr.io/library/busybox:1.37";
/** The machine's proxy in the chain test: it records the first line it is sent and answers 502. */
const UPSTREAM_IP = "172.31.251.11";
const NODE = "mirror.gcr.io/library/node:22-bookworm-slim";

/** The pinned image, by its digest: the same bytes under the name a mirror gave them, else pulled. */
function proxyImage(): string {
  const digest = EGRESS_IMAGE.slice(EGRESS_IMAGE.indexOf("@"));
  for (const ref of [EGRESS_IMAGE, `mirror.gcr.io/ironsh/iron-proxy${digest}`])
    if (docker(["image", "inspect", ref]).status === 0) return ref;
  const pulled = docker(["pull", EGRESS_IMAGE]);
  if (pulled.status !== 0)
    throw new Error(`docker pull ${EGRESS_IMAGE}: ${pulled.stderr}`);
  return EGRESS_IMAGE;
}

function image(ref: string): string {
  if (docker(["image", "inspect", ref]).status !== 0) {
    const pulled = docker(["pull", ref]);
    if (pulled.status !== 0)
      throw new Error(`docker pull ${ref}: ${pulled.stderr}`);
  }
  return ref;
}

describe("the pod's proxy refuses metadata and private addresses (iron-proxy, Docker)", () => {
  const tag = `hq-egress-deny-${process.pid}`;
  const net = tag;
  const dir = tempDir("egress-deny-");
  const started: string[] = [];

  before(() => {
    if (!haveDocker) return;
    const ca = spawnSync(
      "openssl",
      [
        "req",
        "-x509",
        "-newkey",
        "rsa:2048",
        "-nodes",
        "-keyout",
        path.join(dir, "ca.key"),
        "-out",
        path.join(dir, "ca.crt"),
        "-days",
        "1",
        "-subj",
        "/CN=egress-deny test",
        "-addext",
        "basicConstraints=critical,CA:TRUE",
        "-addext",
        "keyUsage=critical,keyCertSign,cRLSign",
      ],
      { encoding: "utf8" },
    );
    if (ca.status !== 0) throw new Error(`openssl: ${ca.stderr}`);
    fs.chmodSync(path.join(dir, "ca.key"), 0o644);
    const made = docker([
      "network",
      "create",
      "--internal",
      "--subnet",
      SUBNET,
      net,
    ]);
    if (made.status !== 0)
      throw new Error(`docker network create: ${made.stderr}`);
    const web = docker([
      "run",
      "-d",
      "--name",
      `${tag}-web`,
      "--network",
      net,
      "--ip",
      WEB_IP,
      image(BUSYBOX),
      "sh",
      "-c",
      "mkdir -p /w && echo reached > /w/index.html && exec httpd -f -p 80 -h /w",
    ]);
    if (web.status !== 0) throw new Error(`web: ${web.stderr}`);
    started.push(`${tag}-web`);
  });

  after(() => {
    if (!haveDocker) return;
    for (const c of started) docker(["rm", "-f", c]);
    docker(["network", "rm", net]);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  /** Start the proxy with the config the engine renders for `upstream`, then ask it for each host. */
  function run(
    name: string,
    upstream: Parameters<typeof podEgress>[2],
    hosts: string[],
    literals: string[] = [],
    env: Record<string, string> = {},
  ): Record<string, string> {
    // The names a hostile resolver would point inward, and the addresses themselves: an address on
    // the list is still dialled only past the deny list (a literal is checked like a name).
    const allow = ["meta.test", "internal.test", "web.test", ...literals];
    const plan = podEgress(
      "dev-alice",
      [{ egress: { proxy: { enabled: true, allow, secrets: [] } } }],
      upstream,
    )!;
    // The plan's own address and the management listener, moved onto this test's network.
    const config = renderProxyConfig({ ...plan, proxyIp: PROXY_IP })
      .replace(/^(\s*ca_cert:).*$/m, "$1 /etc/iron-proxy/ca.crt")
      .replace(/^(\s*ca_key:).*$/m, "$1 /etc/iron-proxy/ca.key");
    const file = path.join(dir, `${name}.yaml`);
    fs.writeFileSync(file, config);
    const container = `${tag}-${name}`;
    const up = docker([
      "run",
      "-d",
      "--name",
      container,
      "--network",
      net,
      "--ip",
      PROXY_IP,
      "-e",
      `${EGRESS_MANAGEMENT_KEY_ENV}=test`,
      ...Object.entries(env).flatMap(([k, v]) => ["-e", `${k}=${v}`]),
      "--add-host",
      "meta.test:169.254.169.254",
      "--add-host",
      "internal.test:10.9.8.7",
      "--add-host",
      `web.test:${WEB_IP}`,
      "-v",
      `${file}:${EGRESS_CONFIG_MOUNT}:ro`,
      "-v",
      `${path.join(dir, "ca.crt")}:/etc/iron-proxy/ca.crt:ro`,
      "-v",
      `${path.join(dir, "ca.key")}:/etc/iron-proxy/ca.key:ro`,
      proxyImage(),
      "-config",
      EGRESS_CONFIG_MOUNT,
    ]);
    if (up.status !== 0) throw new Error(`proxy: ${up.stderr}`);
    started.push(container);
    try {
      // The pod's member: asks the proxy for each host as a pod's resolver would send it there,
      // over HTTP, or over HTTPS with the name in the TLS handshake for a host written `https:…`.
      const tls = hosts.filter((h) => h.startsWith("https:"));
      if (tls.length) {
        const ask = docker([
          "run",
          "--rm",
          "--network",
          net,
          image(NODE),
          "node",
          "-e",
          // Once the proxy listens (it is just started), each host in turn.
          `const https = require("https"), net = require("net");
const ready = (n) => new Promise((ok) => { const s = net.connect(443, "${PROXY_IP}", () => { s.end(); ok(); });
  s.on("error", () => n > 0 ? setTimeout(() => ready(n - 1).then(ok), 200) : ok()); });
ready(50).then(() => { for (const h of ${JSON.stringify(tls.map((h) => h.slice(6)))})
  https.request({ host: "${PROXY_IP}", port: 443, servername: h, headers: { Host: h }, rejectUnauthorized: false, timeout: 5000 },
    (res) => { console.log("https:" + h + " " + res.statusCode); res.resume(); })
  .on("error", (e) => console.log("https:" + h + " " + e.message)).end(); });`,
        ]);
        const out: Record<string, string> = {};
        for (const line of ask.stdout.split("\n")) {
          const [host, ...rest] = line.trim().split(" ");
          if (host) out[host] = rest.join(" ");
        }
        const logs = docker(["logs", container]);
        out.__logs = `${logs.stdout}${logs.stderr}`;
        return out;
      }
      const script = hosts
        .map(
          (h) =>
            `printf '%s ' '${h}'; wget -q -T 5 -O- --header 'Host: ${h}' http://${PROXY_IP}/ 2>&1 | head -1`,
        )
        .join("; echo; ");
      const ask = docker([
        "run",
        "--rm",
        "--network",
        net,
        BUSYBOX,
        "sh",
        "-c",
        `for i in $(seq 1 50); do wget -q -T 1 -O /dev/null http://${PROXY_IP}:9090/ 2>/dev/null && break; nc -z ${PROXY_IP} 80 && break; sleep 0.2; done; ${script}; echo`,
      ]);
      const out: Record<string, string> = {};
      for (const line of ask.stdout.split("\n")) {
        const [host, ...rest] = line.trim().split(" ");
        if (host && hosts.includes(host)) out[host] = rest.join(" ");
      }
      const logs = docker(["logs", container]);
      out.__logs = `${logs.stdout}${logs.stderr}`;
      return out;
    } finally {
      docker(["rm", "-f", container]);
      started.splice(started.indexOf(container), 1);
    }
  }

  dockerIt(
    "with no machine proxy: 169.254.169.254 and a private address are refused by name (at the dial) and as a literal (by the allowlist); the private web server too",
    () => {
      const r = run("direct", {}, [
        "meta.test",
        "internal.test",
        "web.test",
        "169.254.169.254",
        "10.9.8.7",
      ]);
      for (const h of [
        "meta.test",
        "internal.test",
        "web.test",
        "169.254.169.254",
        "10.9.8.7",
      ])
        assert.ok(!r[h]?.includes("reached"));
      assert.ok(
        r.__logs?.includes(
          "dial tcp 169.254.169.254:80: denied by upstream_deny_cidrs",
        ),
        r.__logs,
      );
      assert.ok(
        r.__logs?.includes(
          "dial tcp 10.9.8.7:80: denied by upstream_deny_cidrs",
        ),
        r.__logs,
      );
      assert.ok(
        r.__logs?.includes(
          `dial tcp ${WEB_IP}:80: denied by upstream_deny_cidrs`,
        ),
        r.__logs,
      );
      assert.ok(r["169.254.169.254"]?.includes("403"));
      assert.ok(r["10.9.8.7"]?.includes("403"));
    },
  );

  dockerIt(
    "an address the allowlist names is still refused at the dial: 169.254.169.254 and 10.9.8.7 listed as they are",
    () => {
      const literals = ["169.254.169.254", "10.9.8.7"];
      const r = run("literal", {}, literals, literals);
      for (const h of literals) assert.ok(!r[h]?.includes("reached"));
      assert.ok(
        r.__logs?.includes(
          "dial tcp 169.254.169.254:80: denied by upstream_deny_cidrs",
        ),
        r.__logs,
      );
      assert.ok(
        r.__logs?.includes(
          "dial tcp 10.9.8.7:80: denied by upstream_deny_cidrs",
        ),
        r.__logs,
      );
    },
  );

  dockerIt(
    "the deny list rendered behind a machine proxy at a literal address lets exactly that address through: the web server there answers, metadata and every other private address stay refused",
    () => {
      const upstream = {
        url: `http://${WEB_IP}:80`,
        viaMachine: false,
        host: WEB_IP,
      };
      const r = run("carved", { upstream }, [
        "web.test",
        "meta.test",
        "internal.test",
      ]);
      assert.ok(r["web.test"]?.includes("reached"));
      assert.ok(!r["meta.test"]?.includes("reached"));
      assert.ok(!r["internal.test"]?.includes("reached"));
      assert.ok(
        r.__logs?.includes(
          "dial tcp 169.254.169.254:80: denied by upstream_deny_cidrs",
        ),
        r.__logs,
      );
      assert.ok(
        r.__logs?.includes(
          "dial tcp 10.9.8.7:80: denied by upstream_deny_cidrs",
        ),
        r.__logs,
      );
    },
  );

  dockerIt(
    "behind the machine's proxy, the pod's proxy reaches an allowed name through it (HTTPS_PROXY, the variable the engine's env file gives it): the machine's proxy is sent the CONNECT",
    () => {
      const up = docker([
        "run",
        "-d",
        "--name",
        `${tag}-upstream`,
        "--network",
        net,
        "--ip",
        UPSTREAM_IP,
        image(NODE),
        "node",
        "-e",
        `require("net").createServer((c) => c.once("data", (d) => { console.log("got " + d.toString().split("\\r\\n")[0]); c.end("HTTP/1.1 502 Bad Gateway\\r\\nContent-Length: 0\\r\\n\\r\\n"); })).listen(3128);`,
      ]);
      if (up.status !== 0) throw new Error(`upstream: ${up.stderr}`);
      started.push(`${tag}-upstream`);
      const url = `http://${UPSTREAM_IP}:3128`;
      const r = run(
        "chained",
        { upstream: { url, viaMachine: false, host: UPSTREAM_IP } },
        ["https:chain.test"],
        ["chain.test"],
        { HTTPS_PROXY: url, https_proxy: url },
      );
      const seen = docker(["logs", `${tag}-upstream`]).stdout;
      assert.ok(seen.includes("got CONNECT chain.test:443 HTTP/1.1"), seen);
      // The machine's proxy answered 502, and the pod's proxy passed that on: it did not go around.
      assert.equal(r["https:chain.test"], "502");
      assert.ok(!r.__logs?.includes("denied by upstream_deny_cidrs"), r.__logs);
    },
  );
});
