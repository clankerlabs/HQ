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
  url: "https://github.com/kubernetes-sigs/gateway-api/releases/download/v1.2.1/standard-install.yaml",
  sha256: "97598bf6ab3b33b9b5c5432bdd24de091e4e9c3aa0575ebb0710a2a19cd64d64",
  why: "the Gateway API's resource definitions (standard channel, v1.2.1)",
};

const TRAEFIK_CRDS: PinnedFile = {
  url: "https://raw.githubusercontent.com/traefik/traefik/v3.3.7/docs/content/reference/dynamic-configuration/kubernetes-crd-definition-v1.yml",
  sha256: "acea271c30ab7ccc589ad8ca7e8d1c499ef7fc7b9e10a0d7858764c93b2140ac",
  why: "Traefik's resource definitions (v3.3.7), for the forward-auth Middleware",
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
