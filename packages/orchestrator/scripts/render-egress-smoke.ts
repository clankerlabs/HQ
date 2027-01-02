import * as fs from "node:fs";
import * as path from "node:path";
import { planPod } from "../src/plan/plan.ts";
import { buildPodModel, type PodModelInput } from "../src/pod/build.ts";
import { composeDocument } from "../src/runtime/compose/render.ts";
import {
  EGRESS_MEMBER_CA_PATH,
  egressToken,
  EGRESS_MANAGEMENT_PORT,
  generateCaScript,
  podEgress,
  podEgressConnect,
  renderConnectMap,
  renderProxyConfig,
} from "../src/container/egress.ts";
import { egressDeniedAddresses } from "../src/pod/egress.ts";
import { podPaths } from "../src/container/layout.ts";
import { acmeHost, memberFile, podRead } from "../test/helpers/pod-read.ts";

/**
 * The egress proxy of a pod, rendered for a smoke that boots it:
 *
 *   node scripts/render-egress-smoke.ts <outdir>
 *
 * It builds a pod whose one member turns `egress.proxy` on, renders the pod's
 * compose with the engine's own model (`buildPodModel`) and compose renderer, and keeps from it the
 * proxy service, its network and the CA script, `proxy.yaml` and token the
 * same modules make. The only additions are two stand-ins on the pod's
 * network: an `echo` upstream (what the proxy forwards to) and a `client`
 * that is configured as `net` is: the proxy as its DNS and the CA mounted at
 * the path the members find it. The host paths are re-rooted from
 * `/opt/factory/containers/dev-alice` to `<outdir>`.
 */
const PROJECT = "dev-alice";
const HOST_ROOT = `/opt/factory/containers/${PROJECT}`;
const ECHO_NAME = "echo.smoke.test";
/** Allowed and routed to the same upstream, but named by no secret's rules. */
const OTHER_NAME = "other.smoke.test";
/** The secret the pod declares; its value is a file the job writes. */
const SECRET = "SMOKE_KEY";
/**
 * The CONNECT-capable secret (`agents.http[].connect`): a
 * `perDeveloper` bearer whose value the pod's `net` keeps live with
 * `images/bin/factory-pod-connections`. The job runs that script on the
 * runner against a stub broker and the proxy's real management API.
 */
const LIVE_SECRET = "LIVE_KEY";
const LIVE_NAME = "live.smoke.test";
const LIVE_SERVER = "live";
const ECHO_OCTET = 50;
const CLIENT_IMAGE =
  "curlimages/curl:8.10.1@sha256:d9b4541e214bcd85196d6e92e2753ac6d0ea699f0af5741f8c6cccbfcf00ef4b";
const ECHO_IMAGE =
  "python:3.12.7-alpine3.20@sha256:5049c050bdc68575a10bcb1885baa0689b6c15152d8a56a7e399fb49f783bf98";

const ECHO_PY = `import json
from http.server import BaseHTTPRequestHandler, HTTPServer


class H(BaseHTTPRequestHandler):
    def do_GET(self):
        body = json.dumps({"host": self.headers.get("Host"), "headers": dict(self.headers)}).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *a):
        pass


HTTPServer(("0.0.0.0", 80), H).serve_forever()
`;

/**
 * A stand-in for the gateway's `GET /broker/connections`: answers the JSON
 * in broker.json (re-read per request, so the job connects and disconnects
 * by rewriting it) to a caller that sends the capability; no long-poll.
 */
const BROKER_PY = `import json
import os
import sys
from http.server import BaseHTTPRequestHandler, HTTPServer

STATE = sys.argv[1]
CAP = os.environ["SMOKE_BROKER_SECRET"]


class H(BaseHTTPRequestHandler):
    def do_GET(self):
        if not self.path.startswith("/broker/connections"):
            self.send_response(404)
            self.end_headers()
            return
        if self.headers.get("Authorization") != "Bearer " + CAP or not self.headers.get("x-factory-subject"):
            self.send_response(401)
            self.end_headers()
            return
        with open(STATE, "rb") as f:
            body = f.read()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *a):
        pass


HTTPServer(("127.0.0.1", int(sys.argv[2])), H).serve_forever()
`;

function main(): void {
  const out = process.argv[2];
  if (!out) throw new Error("usage: render-egress-smoke.ts <outdir>");
  const reroot = (s: string) => s.split(HOST_ROOT).join(out);

  const hello = memberFile(
    3000,
    "web",
    {},
    {
      env: { secrets: [SECRET], optionalSecrets: [LIVE_SECRET] },
      egress: {
        proxy: {
          enabled: true,
          allow: ["example.com", OTHER_NAME],
          secrets: [
            { name: SECRET, hosts: [ECHO_NAME], headers: ["Authorization"] },
            {
              name: LIVE_SECRET,
              hosts: [LIVE_NAME],
              headers: ["Authorization"],
              perDeveloper: true,
            },
          ],
        },
      },
      agents: {
        http: [
          {
            name: LIVE_SERVER,
            url: `https://${LIVE_NAME}/mcp/`,
            bearer: LIVE_SECRET,
            connect: {
              scopes: ["apikey:pod"],
              mintUrl: `https://${LIVE_NAME}/api/keys/pod`,
            },
          },
        ],
      },
    },
  );
  const read = podRead([{ slug: "acme/hello", text: hello }], {
    pod: { default: "acme/hello" },
  });
  const spec = acmeHost();
  const pod = planPod(read, "alice", spec);
  if (pod.project !== PROJECT)
    throw new Error(`the pod is ${pod.project}, not ${PROJECT}`);
  const paths = podPaths(spec, pod.project);
  const members = pod.members.map((m) => {
    const r = read.repos.find((x) => x.slug === m.slug)!;
    if (r.kind !== "container" || r.devcontainer.status !== "resolved")
      throw new Error(`fixture member ${m.slug} did not resolve`);
    return {
      member: m,
      manifest: r.devcontainer.manifest,
      paths: paths.member(m.service),
      reservedNames: ["FACTORY_USER", "FACTORY_BROKER_SECRET"],
    };
  });
  const input: PodModelInput = {
    pod,
    paths,
    members,
    netEnvNames: ["FACTORY_USER"],
  };
  const plan = podEgress(
    pod.project,
    members.map((m) => m.manifest),
  );
  if (!plan) throw new Error("the fixture pod has no egress plan");
  const connect = podEgressConnect(
    plan,
    members.map((m) => m.manifest),
  );
  if (connect.length !== 1)
    throw new Error("the fixture pod has no connect-capable server");
  const echoIp = plan.proxyIp.replace(/\.\d+$/, `.${ECHO_OCTET}`);
  // The plan as provisionPod renders it: the connect bearer always present. The proxy refuses
  // every private address (`upstream_deny_cidrs`), and the stand-in upstream sits on the pod's
  // own private network, so the one address it holds is carved out of the engine's own list the
  // way a machine's proxy at a literal address is; every other private range stays refused.
  const live = {
    ...plan,
    deny: egressDeniedAddresses({ host: echoIp }),
    connect: connect.map((c) => c.bearer),
  };
  const doc = composeDocument(buildPodModel(input)) as {
    services: Record<string, Record<string, unknown>>;
    networks: Record<string, unknown>;
  };

  const smoke = {
    name: "egress-smoke",
    services: {
      egress: {
        ...doc.services.egress!,
        extra_hosts: [
          `${ECHO_NAME}:${echoIp}`,
          `${OTHER_NAME}:${echoIp}`,
          `${LIVE_NAME}:${echoIp}`,
        ],
      },
      echo: {
        image: ECHO_IMAGE,
        command: ["python", "-u", "/echo.py"],
        networks: { egress: { ipv4_address: echoIp } },
        volumes: [`${out}/echo.py:/echo.py:ro`],
      },
      client: {
        image: CLIENT_IMAGE,
        entrypoint: ["sleep", "infinity"],
        networks: ["egress"],
        dns: [plan.proxyIp],
        volumes: [`${paths.egress.caCert}:${EGRESS_MEMBER_CA_PATH}:ro`],
        depends_on: ["egress"],
      },
    },
    networks: { egress: doc.networks.egress },
  };

  fs.mkdirSync(path.join(out, "_egress", "secrets"), { recursive: true });
  fs.mkdirSync(path.join(out, "_egress", "fallback"), { recursive: true });
  fs.mkdirSync(path.join(out, "_egress", "config"), { recursive: true });
  fs.writeFileSync(path.join(out, "echo.py"), ECHO_PY);
  fs.writeFileSync(path.join(out, "broker.py"), BROKER_PY);
  fs.writeFileSync(
    path.join(out, "_egress", "connect.json"),
    renderConnectMap(connect, false),
  );
  fs.writeFileSync(
    path.join(out, "compose.json"),
    reroot(`${JSON.stringify(smoke, null, 2)}\n`),
  );
  fs.writeFileSync(
    path.join(out, "_egress", "config", "proxy.yaml"),
    renderProxyConfig(live),
  );
  fs.writeFileSync(
    path.join(out, "ca.sh"),
    reroot(
      `#!/bin/bash\nset -euo pipefail\n${generateCaScript(paths.egress, PROJECT, (s) => `'${s}'`)}`,
    ),
    { mode: 0o755 },
  );
  fs.writeFileSync(
    path.join(out, "plan.env"),
    [
      `SECRET_NAME=${SECRET}`,
      `TOKEN=${egressToken(PROJECT, SECRET)}`,
      `LIVE_SECRET=${LIVE_SECRET}`,
      `LIVE_SERVER=${LIVE_SERVER}`,
      `LIVE_NAME=${LIVE_NAME}`,
      `LIVE_TOKEN=${egressToken(PROJECT, LIVE_SECRET)}`,
      `MANAGEMENT_URL=http://${plan.proxyIp}:${EGRESS_MANAGEMENT_PORT}`,
      // The engine's own port: the lockdown step hands it to `net`'s
      // `apply_egress_lockdown` exactly as env.ts hands it to `net`.
      `MANAGEMENT_PORT=${EGRESS_MANAGEMENT_PORT}`,
      `ECHO_IP=${echoIp}`,
      `PROXY_IP=${plan.proxyIp}`,
      `ECHO_NAME=${ECHO_NAME}`,
      `OTHER_NAME=${OTHER_NAME}`,
      `CA_PATH=${EGRESS_MEMBER_CA_PATH}`,
      `CA_CN="factory egress CA (${PROJECT})"`,
      "",
    ].join("\n"),
  );
}

main();
