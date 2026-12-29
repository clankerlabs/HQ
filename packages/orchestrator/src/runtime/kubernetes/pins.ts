import { createHash } from "node:crypto";

/**
 * The CustomResourceDefinitions the host's front door needs on a cluster, each a release file pinned
 * by its SHA-256: the Gateway API's standard channel (GatewayClass, Gateway, HTTPRoute, GRPCRoute,
 * ReferenceGrant) at the version Traefik's Gateway provider implements, and Traefik's own (the
 * Middleware a gated route names). The engine downloads each one, refuses it when the digest differs,
 * and declares its objects in the host's stack (`host.ts`). A newer version is a change of this file.
 */
export interface PinnedFile {
  url: string;
  sha256: string;
  /** What it is, for a refusal and the egress list. */
  why: string;
}

const GATEWAY_API_CRDS: PinnedFile = {
  url: "https://github.com/kubernetes-sigs/gateway-api/releases/download/v1.7.0/standard-install.yaml",
  sha256: "4e2602c4cbe1afbc394d86f4ac6522e1a5263b01133bba1e40a6d1a549e753a1",
  why: "the Gateway API's resource definitions (standard channel, v1.7.0)",
};

const TRAEFIK_CRDS: PinnedFile = {
  url: "https://raw.githubusercontent.com/traefik/traefik/v3.8.3/docs/content/reference/dynamic-configuration/kubernetes-crd-definition-v1.yml",
  sha256: "738e117f2ef0b8301c12eb05046515a7466c6d95bc46b1365f6801cfa39dbaeb",
  why: "Traefik's resource definitions (v3.8.3), for the forward-auth Middleware",
};

export const CLUSTER_PINS: readonly PinnedFile[] = [
  GATEWAY_API_CRDS,
  TRAEFIK_CRDS,
];

type FetchText = (
  url: string,
) => Promise<{ ok: boolean; status: number; text(): Promise<string> }>;

/** One pinned file's text, refused when it is not the bytes the pin names. */
export async function fetchPinned(
  pin: PinnedFile,
  fetchText: FetchText,
): Promise<string> {
  const res = await fetchText(pin.url);
  if (!res.ok) throw new Error(`${pin.why}: ${pin.url} answered ${res.status}`);
  const text = await res.text();
  const got = createHash("sha256").update(text).digest("hex");
  if (got !== pin.sha256)
    throw new Error(
      `${pin.why}: ${pin.url} is not the pinned file (SHA-256 ${got}, pinned ${pin.sha256})`,
    );
  return text;
}
