import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { TRAEFIK_IMAGE_PINNED } from "../src/host/layout.js";
import {
  definitionObjects,
  frontDoorObjects,
} from "../src/runtime/kubernetes/host.js";
import { gatewaySnapshotObject } from "../src/runtime/kubernetes/snapshot.js";
import { parseAllDocuments } from "yaml";
import { CLUSTER_PINS, fetchPinned } from "../src/runtime/kubernetes/pins.js";
import { objectsYaml } from "./helpers/kube-pods.js";
import { REPO_ROOT } from "./helpers/specs.js";

/**
 * The kubernetes runtime's objects against the API's own schemas (network lane, `pnpm run test:net`):
 * kubeconform, pinned by its release digest, validates the golden rendering of alice's pods
 * (`runtime-kubernetes.test.ts`), the host's gateway (`runtime-kubernetes-gateway.test.ts`) and the host's front door, strictly (an unknown field is an error),
 * for Kubernetes 1.31, the Gateway API's and Traefik's kinds from the CRDs catalog at one commit. The schemas of the
 * kinds we write are kept in test/fixtures/kube-schemas.json, without their descriptions: they never change, and the
 * host they come from refuses a runner that asks too often. A new kind is reported as one with no schema; then run this
 * file once with UPDATE_KUBE_SCHEMAS=1.
 * The cluster's pinned definitions are downloaded and checked against their digests.
 */
const KUBECONFORM = {
  version: "v0.7.0",
  sha256: {
    x64: "c31518ddd122663b3f3aa874cfe8178cb0988de944f29c74a0b9260920d115d3",
    arm64: "cc907ccf9e3c34523f0f32b69745265e0a6908ca85b92f41931d4537860eb83c",
  } as Record<string, string>,
};
const SCHEMA_SOURCES = [
  "https://raw.githubusercontent.com/yannh/kubernetes-json-schema/master/v1.31.0-standalone-strict/{file}",
  "https://raw.githubusercontent.com/datreeio/CRDs-catalog/3b743852b824013b4c6f16fbe7668882adb3e9af/{file}",
] as const;
const SCHEMAS = path.join(__dirname, "fixtures", "kube-schemas.json");
const GOLDEN = path.join(__dirname, "fixtures", "golden");

function curl(url: string, out: string): void {
  const r = spawnSync(
    "curl",
    ["-fsSL", "--retry", "8", "--retry-max-time", "200", "-o", out, url],
    {
      encoding: "utf8",
    },
  );
  if (r.status !== 0) throw new Error(`curl ${url}: ${r.stderr}`);
}

/** `<group>/<kind>_<version>`, as the schemas are kept and as kubeconform asks for them: a core kind's group is `v1`. */
const schemaKey = (o: { apiVersion: string; kind: string }): string =>
  `${o.apiVersion.split("/")[0]}/${o.kind.toLowerCase()}_${o.apiVersion.split("/").at(-1)}`;

/** Groups named like Kubernetes' own whose kinds are installed: the catalog has them. */
const INSTALLED = ["gateway.networking.k8s.io", "snapshot.storage.k8s.io"];

/** The schema of one kind, from the source that has it: Kubernetes' own kinds, or the catalog's. */
function downloadSchema(o: { apiVersion: string; kind: string }): unknown {
  const parts = o.apiVersion.split("/");
  const version = parts.at(-1)!;
  const group = parts.length > 1 ? parts[0]! : "";
  const kind = o.kind.toLowerCase();
  const builtIn =
    !group.includes(".") ||
    (group.endsWith(".k8s.io") && !INSTALLED.includes(group));
  const out = path.join(
    fs.mkdtempSync(path.join(os.tmpdir(), "kube-schema-")),
    "schema.json",
  );
  curl(
    builtIn
      ? SCHEMA_SOURCES[0].replace(
          "{file}",
          `${[kind, group.split(".")[0], version].filter(Boolean).join("-")}.json`,
        )
      : SCHEMA_SOURCES[1].replace("{file}", `${group}/${kind}_${version}.json`),
    out,
  );
  // A `description` that is text is documentation; one that is a schema is a field of that name.
  return JSON.parse(fs.readFileSync(out, "utf8"), (key, value: unknown) =>
    key === "description" && typeof value === "string" ? undefined : value,
  );
}

function kubeconform(): string {
  const arch = os.arch();
  const sum = KUBECONFORM.sha256[arch];
  if (process.platform !== "linux" || !sum)
    throw new Error(`no pinned kubeconform for ${process.platform}/${arch}`);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kubeconform-"));
  const tgz = path.join(dir, "kubeconform.tar.gz");
  curl(
    `https://github.com/yannh/kubeconform/releases/download/${KUBECONFORM.version}/kubeconform-linux-${arch === "x64" ? "amd64" : "arm64"}.tar.gz`,
    tgz,
  );
  const got = createHash("sha256").update(fs.readFileSync(tgz)).digest("hex");
  expect(got).toBe(sum);
  const x = spawnSync("tar", ["-xzf", tgz, "-C", dir, "kubeconform"], {
    encoding: "utf8",
  });
  if (x.status !== 0) throw new Error(`tar: ${x.stderr}`);
  return path.join(dir, "kubeconform");
}

describe("the kubernetes runtime's objects against the API's schemas (network)", () => {
  let bin: string;
  beforeAll(() => {
    bin = kubeconform();
  }, 240_000);

  const schemas = fs.mkdtempSync(path.join(os.tmpdir(), "kube-schemas-"));
  const held: { schemas: Record<string, unknown> } = fs.existsSync(SCHEMAS)
    ? JSON.parse(fs.readFileSync(SCHEMAS, "utf8"))
    : { schemas: {} };
  const write = (key: string) => {
    const file = path.join(schemas, `${key}.json`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(held.schemas[key]));
  };
  Object.keys(held.schemas).forEach(write);
  const update = (yaml: string) => {
    for (const doc of parseAllDocuments(yaml)) {
      const o = doc.toJS() as { apiVersion: string; kind: string } | null;
      if (!o || held.schemas[schemaKey(o)]) continue;
      held.schemas[schemaKey(o)] = downloadSchema(o);
      write(schemaKey(o));
    }
    const sorted = Object.fromEntries(
      Object.entries(held.schemas).sort(([a], [b]) => (a < b ? -1 : 1)),
    );
    fs.writeFileSync(SCHEMAS, `${JSON.stringify({ schemas: sorted })}\n`);
  };

  const validate = (yaml: string) => {
    if (process.env.UPDATE_KUBE_SCHEMAS) update(yaml);
    const at = `${schemas}/{{ .Group }}/{{ .ResourceKind }}_{{ .ResourceAPIVersion }}.json`;
    const r = spawnSync(
      bin,
      [
        "-strict",
        "-summary",
        "-output",
        "text",
        "-kubernetes-version",
        "1.31.0",
        "-schema-location",
        at,
        "-",
      ],
      { input: yaml, encoding: "utf8", timeout: 60_000 },
    );
    return { status: r.status, out: `${r.stdout}${r.stderr}` };
  };

  it.each([
    "pod-dev-alice.kubernetes.yaml",
    "pod-dev-alice-isolated.kubernetes.yaml",
    "gateway.kubernetes.yaml",
    // The front door of a cluster you have: a load balancer, the HTTPS listener and cert-manager's Certificate.
    "front-door.cluster.kubernetes.yaml",
  ])(
    "%s is valid, every object, strictly",
    (file) => {
      const r = validate(fs.readFileSync(path.join(GOLDEN, file), "utf8"));
      expect(r.out).toMatch(/Invalid: 0, Errors: 0, Skipped: 0/);
      expect(r.status).toBe(0);
    },
    60_000,
  );

  it("the host's front door is valid once its names are filled in", () => {
    const objects = frontDoorObjects({
      id: "local",
      cluster: { kubeconfig: "/k" },
      frontDoor: fs.readFileSync(
        path.join(REPO_ROOT, "packages/orchestrator/host/k8s/front-door.yaml"),
        "utf8",
      ),
      traefikImage: TRAEFIK_IMAGE_PINNED,
      hostPort: 80,
      crds: [],
    });
    const r = validate(objectsYaml(objects));
    expect(r.out).toMatch(/7 resources found .* Valid: 7, Invalid: 0/);
    expect(r.status).toBe(0);
  }, 60_000);

  it("a volume snapshot of the gateway's claim is valid", () => {
    const r = validate(
      objectsYaml([
        gatewaySnapshotObject({ id: "local" }, "gateway-20261218", "csi"),
      ]),
    );
    expect(r.out).toMatch(/1 resource found .* Valid: 1, Invalid: 0/);
    expect(r.status).toBe(0);
  }, 60_000);

  /** Every definition the pinned files declare, collected as each file is checked. */
  const declared: string[] = [];

  it.each(CLUSTER_PINS.map((p) => [p.why, p] as const))(
    "%s is the pinned file",
    async (_why, pin) => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kube-pin-"));
      const out = path.join(dir, "file.yaml");
      const text = await fetchPinned(pin, async (url) => {
        curl(url, out);
        return {
          ok: true,
          status: 200,
          text: async () => fs.readFileSync(out, "utf8"),
        };
      });
      expect(text).toMatch(/kind: CustomResourceDefinition/);
      // Every document of a pinned file is a definition the front door can declare, and carries no status.
      const defs = definitionObjects([text]);
      expect(defs.length).toBeGreaterThan(0);
      for (const d of defs) expect(d).not.toHaveProperty("status");
      declared.push(...defs.map((d) => d.metadata.name));
    },
    240_000,
  );

  it("the plan's list of definitions (test/fixtures/pinned-crd-names.json) is exactly what the pinned files declare", () => {
    const listed: string[] = JSON.parse(
      fs.readFileSync(
        path.join(__dirname, "fixtures", "pinned-crd-names.json"),
        "utf8",
      ),
    );
    expect([...declared].sort()).toEqual([...listed].sort());
  });
});
