import { describe, it, expect } from "@jest/globals";
import * as yaml from "yaml";
import {
  gatewayEnv,
  gatewaySecretFiles,
  renderGatewayCompose,
} from "../src/host/gateway.js";
import { readHostFiles } from "../src/host/files.js";
import { buildGatewayModel } from "../src/pod/gateway.js";
import { hostGatewayImage } from "../src/replica.js";
import {
  GATEWAY_APP_PORT,
  GATEWAY_PORT,
  GATEWAY_UID,
  gatewayRowsOf,
} from "../src/schema/gateway-config.js";
import { HostSpecSchema } from "../src/schema/host.js";
import { freshSpec, REPO_ROOT } from "./helpers/specs.js";
import {
  GATEWAY_SECRET_CANARIES,
  kindGatewayHost,
  kindGatewayValues,
} from "./helpers/kube-gateway.js";

/**
 * THE PORTABLE GATEWAY MODEL (`src/pod/gateway.ts`): the host's gateway with no runtime in it. Every runtime renders
 * it; this suite holds the one that exists on every machine (the compose file the host's converge writes)
 * to what the model says, so a runtime that reads the model and the compose file agree about the same
 * gateway: its image, the values it gets, the credentials it holds as files, the one volume, the user,
 * the ceilings and the names it answers on.
 */
const COMPOSE_TEMPLATE = readHostFiles(REPO_ROOT).gatewayCompose;

/** A machine host with a gateway: the model does not care which runtime renders it. */
function machineHost(app: boolean) {
  return HostSpecSchema.parse({
    ...(freshSpec() as object),
    gateway: {
      host: "api.acme.example",
      imageTag: "v1.2.3",
      ...(app ? { app: { serve: "host" } } : {}),
    },
  });
}

describe("the gateway model", () => {
  it("is the table read once: image, plain values, credentials, ports, names", () => {
    const spec = machineHost(true);
    const values = gatewayEnv(spec, GATEWAY_SECRET_CANARIES, ["acme/hello"]);
    const m = buildGatewayModel(spec, values);
    expect(m.host).toBe(spec.id);
    expect(m.image).toBe(`${hostGatewayImage(spec)}:v1.2.3`);
    expect(m.user).toBe(GATEWAY_UID);
    expect(m.data).toEqual({ path: "/data" });
    expect(m.ports).toEqual({ api: GATEWAY_PORT, app: GATEWAY_APP_PORT });
    expect(m.health).toEqual({ path: "/healthz", port: GATEWAY_PORT });
    expect(m.limits).toEqual({ memoryMib: 2048, processes: 1024 });
    expect(m.routes).toEqual([
      { name: "gateway", hostname: "api.acme.example", port: GATEWAY_PORT },
      {
        name: "app",
        hostname: `app.${spec.dns.zones[0]}`,
        port: GATEWAY_APP_PORT,
      },
    ]);
    // Plain values only: no credential, none that only compose reads, the table's defaults filled in.
    expect(Object.keys(m.env)).not.toContain("FACTORY_GATEWAY_TAG");
    expect(m.env.GATEWAY_GITHUB_REPOS).toBe("acme/hello");
    expect(m.env.GATEWAY_PUBLIC_ORIGIN).toBe("https://api.acme.example");
    expect(JSON.stringify(m)).not.toContain("LEAK-CANARY");
    expect(m.credentials.map((c) => c.env)).toEqual(
      expect.arrayContaining([
        "GATEWAY_GITHUB_APP_KEY",
        "GATEWAY_BROKER_SECRET",
      ]),
    );
    for (const c of m.credentials) expect(c.file).toBe(c.env.toLowerCase());
    expect(buildGatewayModel(machineHost(false), values).ports.app).toBe(
      undefined,
    );
  });

  it("refuses a host with no gateway, one that runs elsewhere, and values that did not resolve", () => {
    const spec = machineHost(false);
    const values = gatewayEnv(spec, GATEWAY_SECRET_CANARIES, ["acme/hello"]);
    expect(() =>
      buildGatewayModel(HostSpecSchema.parse(freshSpec()), values),
    ).toThrow(/has no `gateway:` block/);
    expect(() =>
      buildGatewayModel(
        { ...spec, gateway: { ...spec.gateway!, remote: true } },
        values,
      ),
    ).toThrow(/runs the gateway on another host/);
    const { FACTORY_GATEWAY_TAG: _tag, ...noTag } = values;
    expect(() => buildGatewayModel(spec, noTag)).toThrow(
      /no gateway image tag/,
    );
    const { GATEWAY_PUBLIC_ORIGIN: _origin, ...noOrigin } = values;
    expect(() => buildGatewayModel(spec, noOrigin)).toThrow(
      /GATEWAY_PUBLIC_ORIGIN .* was not resolved/,
    );
  });

  describe.each([
    ["a host that serves the app", true],
    ["a host that does not", false],
  ])("compose renders the same gateway: %s", (_name, app) => {
    const spec = machineHost(app);
    const values = gatewayEnv(spec, GATEWAY_SECRET_CANARIES, ["acme/hello"]);
    const model = buildGatewayModel(spec, values);
    const compose = yaml.parse(
      renderGatewayCompose(
        COMPOSE_TEMPLATE,
        hostGatewayImage(spec),
        app,
        undefined,
        false,
      ),
    ) as {
      services: {
        gateway: {
          image: string;
          environment: Record<string, string>;
          secrets: string[];
          volumes: string[];
          cap_drop: string[];
          security_opt: string[];
          pids_limit: number;
          mem_limit: string;
        };
      };
      secrets: Record<string, { file: string }>;
    };
    const svc = compose.services.gateway;

    it("the image, less the tag compose interpolates", () => {
      expect(svc.image).toBe(
        `${hostGatewayImage(spec)}:\${FACTORY_GATEWAY_TAG}`,
      );
      expect(model.image).toBe(
        `${hostGatewayImage(spec)}:${values.FACTORY_GATEWAY_TAG}`,
      );
    });

    it("the same plain values, each interpolated from the one the model holds, and the same credentials as files", () => {
      const plain = Object.entries(svc.environment).filter(
        ([k]) => !k.endsWith("_FILE"),
      );
      // Every plain name compose passes is one the model holds or leaves out only because it is unset and optional.
      for (const [k] of plain) {
        const row = gatewayRowsOf(spec).find((r) => r.env === k)!;
        expect(row.consumer).toBe("service");
        expect(row.sensitive).toBe(false);
        if (row.required) expect(Object.keys(model.env)).toContain(k);
      }
      for (const k of Object.keys(model.env))
        expect(plain.map(([n]) => n)).toContain(k);
      const files = Object.entries(svc.environment)
        .filter(([k]) => k.endsWith("_FILE"))
        .map(([k, v]) => [k.replace(/_FILE$/, ""), v.split("/").pop()]);
      expect(files).toEqual(model.credentials.map((c) => [c.env, c.file]));
      expect(svc.secrets).toEqual(model.credentials.map((c) => c.file));
      expect(Object.keys(compose.secrets)).toEqual(svc.secrets);
      // The files the converge writes are the model's credentials, an unset optional one empty.
      expect(
        gatewaySecretFiles(values, false, false).map((f) => f.name),
      ).toEqual(model.credentials.map((c) => c.file));
    });

    it("one volume at /data, every capability dropped, nothing gained, and the model's ceilings", () => {
      expect(svc.volumes).toEqual([`gateway-data:${model.data.path}`]);
      expect(svc.cap_drop).toEqual(["ALL"]);
      expect(svc.security_opt).toEqual(["no-new-privileges:true"]);
      expect(svc.pids_limit).toBe(model.limits.processes);
      expect(svc.mem_limit).toBe(`${model.limits.memoryMib / 1024}g`);
    });
  });

  it("a gateway cluster node is the model's too: its port is read from the address the table computes", () => {
    const spec = machineHost(false);
    const clustered = HostSpecSchema.parse({
      ...spec,
      gateway: {
        ...spec.gateway!,
        cluster: {
          bucket: "s3://acme-hq/",
          endpoint: "https://acct.r2.cloudflarestorage.com",
          port: 7100,
        },
      },
    });
    const values = gatewayEnv(
      clustered,
      {
        ...GATEWAY_SECRET_CANARIES,
        gatewayClusterKey: "c".repeat(64),
        gatewayClusterAccessKeyId: "cluster-access-id-LEAK-CANARY",
        gatewayClusterSecretAccessKey: "cluster-secret-LEAK-CANARY",
      },
      ["acme/hello"],
    );
    expect(buildGatewayModel(clustered, values).ports.cluster).toBe(7100);
  });

  it("the kind host's gateway is a model of the same shape", () => {
    const spec = kindGatewayHost();
    const m = buildGatewayModel(spec, kindGatewayValues(spec));
    expect(m.routes.map((r) => r.hostname)).toEqual([
      "gateway.localhost",
      "app.localhost",
    ]);
    expect(m.env.GATEWAY_PUBLIC_ORIGIN).toBe("http://gateway.localhost");
  });
});
