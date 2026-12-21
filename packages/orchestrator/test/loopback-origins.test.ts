import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, it, expect } from "@jest/globals";
import { podGatewayOrigin } from "../src/container/front-network.js";
import { brokerFor } from "../src/container/broker.js";
import { readHostFiles } from "../src/host/files.js";
import { renderGatewayRoute } from "../src/host/gateway.js";
import { engineFetch } from "../src/host/loopback-fetch.js";
import { podGateDefaults } from "../src/schema/gateway-config.js";
import { isLoopbackName, webOrigin } from "../src/schema/origin.js";
import type { FetchLike } from "../src/providers/ingress/cloudflare-tunnel.js";
import { validateDevcontainerText } from "../src/validate.js";
import { containerRoutesGated } from "../src/container/routes.js";
import { freshSpec, REPO_ROOT } from "./helpers/specs.js";

/**
 * A host that is this machine names everything under `localhost` and serves it over plain HTTP on
 * the loopback. Every origin the engine writes follows from one rule (`webOrigin`), a container
 * reaches the gateway by Traefik's container name (its own loopback is not the machine's), and the
 * engine itself sends a `*.localhost` request to 127.0.0.1 (Node's resolver knows `localhost` alone).
 */
const thisMachine = (port?: number) =>
  freshSpec({
    machine: { provider: "existing" },
    runtime: "compose",
    transport: { provider: "local", ...(port ? { local: { port } } : {}) },
    ingress: { provider: "none" },
    access: { provider: "none" },
    dns: { provider: "manual", zones: ["localhost"] },
    gateway: { host: "gateway.localhost", imageTag: "v1.0.0" },
  } as never);

describe("webOrigin", () => {
  it("is https for a published name and http on the loopback, with the port when it is not 80", () => {
    const server = freshSpec();
    expect(webOrigin(server, "dev-alice.acme.example")).toBe(
      "https://dev-alice.acme.example",
    );
    expect(webOrigin(thisMachine(), "dev-alice.localhost")).toBe(
      "http://dev-alice.localhost",
    );
    expect(webOrigin(thisMachine(8080), "dev-alice.localhost")).toBe(
      "http://dev-alice.localhost:8080",
    );
    // A real name on a local host (a tailnet with a certificate) is still https.
    expect(webOrigin(thisMachine(8080), "dev-alice.acme.example")).toBe(
      "https://dev-alice.acme.example",
    );
  });

  it("reads only the zone, never a lookalike", () => {
    expect(isLoopbackName("localhost")).toBe(true);
    expect(isLoopbackName("Gateway.LOCALHOST.")).toBe(true);
    expect(isLoopbackName("localhost.acme.example")).toBe(false);
    expect(isLoopbackName("notlocalhost")).toBe(false);
  });

  it("sends a browser without a pod cookie to the app on the loopback", () => {
    expect(podGateDefaults(thisMachine(8080))).toEqual({
      zone: "localhost",
      appOrigin: "http://app.localhost:8080",
    });
  });
});

describe("a container's way to the gateway", () => {
  it("is Traefik's container name on the loopback, the public origin elsewhere", () => {
    expect(podGatewayOrigin(thisMachine(8080))).toBe("http://traefik");
    expect(
      podGatewayOrigin(
        freshSpec({
          gateway: { host: "gw.acme.example", imageTag: "v1.0.0" },
        } as never),
      ),
    ).toBe("https://gw.acme.example");
  });

  it("is routed to the gateway by Traefik, and only on a loopback host", () => {
    const files = readHostFiles(REPO_ROOT);
    const local = renderGatewayRoute(thisMachine(), files.gatewayRoute);
    expect(local).toContain(
      'rule: "Host(`gateway.localhost`) || Host(`traefik`)"',
    );
    const server = renderGatewayRoute(
      freshSpec({
        gateway: { host: "gw.acme.example", imageTag: "v1.0.0" },
      } as never),
      files.gatewayRoute,
    );
    expect(server).toContain('rule: "Host(`gw.acme.example`)"\n');
    expect(server).not.toContain("Host(`traefik`)");
  });

  it("hands the pod the container address and probes the gateway at its own origin", async () => {
    const spec = thisMachine(8080);
    const urls: string[] = [];
    const f: FetchLike = async (url) => {
      urls.push(url);
      return new Response(null, { status: 204 });
    };
    const b = await brokerFor(
      spec,
      { [spec.gateway!.brokerSecretFrom.replace(/^secret:/, "")]: "s" },
      { login: "alice", subject: async () => "github:42" },
      ["https://github.com/o/a.git"],
      f,
    );
    expect(b?.url).toBe("http://traefik/broker/git-credential");
    expect(urls).toEqual([
      "http://gateway.localhost:8080/broker/git-credential?probe=1&repo=o%2Fa",
    ]);
  });
});

describe("engineFetch", () => {
  async function listen(): Promise<{
    port: number;
    seen: { host?: string; method?: string; url?: string; body: string }[];
    close: () => Promise<void>;
  }> {
    const seen: {
      host?: string;
      method?: string;
      url?: string;
      body: string;
    }[] = [];
    const server = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        const h: IncomingHttpHeaders = req.headers;
        seen.push({ host: h.host, method: req.method, url: req.url, body });
        res.writeHead(201, { "x-answer": "yes" });
        res.end("made");
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    return {
      port: (server.address() as AddressInfo).port,
      seen,
      close: () => new Promise((r) => server.close(() => r())),
    };
  }

  it("sends a localhost name to 127.0.0.1 and keeps the name as the Host Traefik routes on", async () => {
    const srv = await listen();
    try {
      const res = await engineFetch()(
        `http://dev-alice.localhost:${srv.port}/path?q=1`,
        { method: "POST", headers: { "x-a": "b" }, body: "hi" },
      );
      expect(res.status).toBe(201);
      expect(res.ok).toBe(true);
      expect(await res.text()).toBe("made");
      expect(res.headers?.get("X-Answer")).toBe("yes");
      expect(srv.seen).toEqual([
        {
          host: `dev-alice.localhost:${srv.port}`,
          method: "POST",
          url: "/path?q=1",
          body: "hi",
        },
      ]);
    } finally {
      await srv.close();
    }
  });

  it("passes every other URL to fetch as it is, and refuses https on the loopback", async () => {
    const urls: string[] = [];
    const inner: FetchLike = async (url) => {
      urls.push(url);
      return new Response("x");
    };
    await engineFetch(inner)("https://gw.acme.example/x");
    expect(urls).toEqual(["https://gw.acme.example/x"]);
    await expect(
      engineFetch(inner)("https://gateway.localhost/x"),
    ).rejects.toThrow(/http on this machine/);
    expect(urls).toHaveLength(1);
  });
});

describe("validate on a host that is this machine", () => {
  it("asks no pull token for a machine image and does not call a loopback port unreachable", async () => {
    const r = await validateDevcontainerText(
      {
        image: "localhost/hq/factory-base:3",
        forwardPorts: [8080],
        portsAttributes: { "8080": { label: "web" } },
        customizations: {
          orchestrator: {
            repo: { name: "hello", url: "https://github.com/acme/hello" },
            ports: { web: { public: true, health: "/" } },
          },
        },
      },
      {
        baseDir: REPO_ROOT,
        label: "hello",
        hostSpec: { spec: thisMachine(), source: "local.yml" },
      },
    );
    expect(r.errors).toEqual([]);
    expect(r.warnings.join("\n")).not.toMatch(/pull token|reachable only/);
  });
});

describe("a single container's routes and the sign-in gate", () => {
  it("are gated with a gateway, fail closed without one, and open only under the loopback zone", () => {
    expect(containerRoutesGated({ gateway: {} }, "localhost")).toBe(true);
    expect(containerRoutesGated({ gateway: {} }, "acme.example")).toBe(true);
    expect(containerRoutesGated({}, "acme.example")).toBe(true);
    expect(containerRoutesGated({}, "localhost")).toBe(false);
  });
});
