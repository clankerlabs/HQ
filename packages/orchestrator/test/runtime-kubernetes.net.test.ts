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
import { CLUSTER_PINS, fetchPinned } from "../src/runtime/kubernetes/pins.js";
import { objectsYaml } from "./helpers/kube-pods.js";
import { REPO_ROOT } from "./helpers/specs.js";

/**
 * The kubernetes runtime's objects against the API's own schemas (network lane, `pnpm run test:net`):
 * kubeconform, pinned by its release digest, validates the golden rendering of alice's pods
 * (`runtime-kubernetes.test.ts`), the host's gateway (`runtime-kubernetes-gateway.test.ts`) and the host's front door, strictly (an unknown field is an error),
 * for Kubernetes 1.31, the Gateway API's and Traefik's kinds from the CRDs catalog at one commit.
 * The cluster's pinned definitions are downloaded and checked against their digests.
 */
const KUBECONFORM = {
  version: "v0.7.0",
  sha256: {
    x64: "c31518ddd122663b3f3aa874cfe8178cb0988de944f29c74a0b9260920d115d3",
    arm64: "cc907ccf9e3c34523f0f32b69745265e0a6908ca85b92f41931d4537860eb83c",
  } as Record<string, string>,
};
const CRDS_CATALOG =
  "https://raw.githubusercontent.com/datreeio/CRDs-catalog/3b743852b824013b4c6f16fbe7668882adb3e9af/{{.Group}}/{{.ResourceKind}}_{{.ResourceAPIVersion}}.json";
const GOLDEN = path.join(__dirname, "fixtures", "golden");

function curl(url: string, out: string): void {
  const r = spawnSync("curl", ["-fsSL", "--retry", "3", "-o", out, url], {
    encoding: "utf8",
  });
  if (r.status !== 0) throw new Error(`curl ${url}: ${r.stderr}`);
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
  }, 120_000);

  // One folder of downloaded schemas for the whole file, so a kind is fetched once and not once per case. A host that
  // refuses a download (GitHub limits how often a runner may ask) says nothing about the object: that alone is asked
  // again, after a wait and with what is already held. An invalid object is reported at the first answer.
  const schemas = fs.mkdtempSync(path.join(os.tmpdir(), "kube-schemas-"));
  const validateOnce = (yaml: string) => {
    const r = spawnSync(
      bin,
      [
        "-strict",
        "-summary",
        "-output",
        "text",
        "-cache",
        schemas,
        "-kubernetes-version",
        "1.31.0",
        "-schema-location",
        "default",
        "-schema-location",
        CRDS_CATALOG,
        "-",
      ],
      { input: yaml, encoding: "utf8", timeout: 60_000 },
    );
    return { status: r.status, out: `${r.stdout}${r.stderr}` };
  };
  const validate = async (yaml: string) => {
    let r = validateOnce(yaml);
    for (const seconds of [15, 30, 60]) {
      if (!r.out.includes("failed downloading schema")) break;
      await new Promise((done) => setTimeout(done, seconds * 1000));
      r = validateOnce(yaml);
    }
    return r;
  };

  it.each([
    "pod-dev-alice.kubernetes.yaml",
    "pod-dev-alice-isolated.kubernetes.yaml",
    "gateway.kubernetes.yaml",
    // The front door of a cluster you have: a load balancer, the HTTPS listener and cert-manager's Certificate.
    "front-door.cluster.kubernetes.yaml",
  ])(
    "%s is valid, every object, strictly",
    async (file) => {
      const r = await validate(
        fs.readFileSync(path.join(GOLDEN, file), "utf8"),
      );
      expect(r.out).toMatch(/Invalid: 0, Errors: 0, Skipped: 0/);
      expect(r.status).toBe(0);
    },
    360_000,
  );

  it("the host's front door is valid once its names are filled in", async () => {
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
    const r = await validate(objectsYaml(objects));
    expect(r.out).toMatch(/7 resources found .* Valid: 7, Invalid: 0/);
    expect(r.status).toBe(0);
  }, 360_000);

  it("a volume snapshot of the gateway's claim is valid", async () => {
    const r = await validate(
      objectsYaml([
        gatewaySnapshotObject({ id: "local" }, "gateway-20261218", "csi"),
      ]),
    );
    expect(r.out).toMatch(/1 resource found .* Valid: 1, Invalid: 0/);
    expect(r.status).toBe(0);
  }, 360_000);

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
    120_000,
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
