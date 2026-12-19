/**
 * The kind release a `machine.provider: kind` host makes its cluster with, and the node image it runs,
 * pinned: the binary by its release asset and checksum (kind publishes one `<asset>.sha256sum` beside
 * each), the node image by digest (the default node image of that release,
 * `pkg/apis/config/defaults/image.go` at the tag). A newer kind is a change of this file.
 */
export const KIND_VERSION = "v0.33.0";

const RELEASE = `https://github.com/kubernetes-sigs/kind/releases/download/${KIND_VERSION}`;

/** The binary of each architecture this machine may be, with its SHA-256. */
export const KIND_ASSETS = {
  amd64: {
    url: `${RELEASE}/kind-linux-amd64`,
    sha256: "aee6151561422756b764a4ae28e7f44cda5af5a9eead3cc9985112b1de8d8e0d",
  },
  arm64: {
    url: `${RELEASE}/kind-linux-arm64`,
    sha256: "20022bee6cfcd5086cb7234d218e3454e6090022f2a8f55d1fa7fcf42c3867a2",
  },
} as const;

export type KindArch = keyof typeof KIND_ASSETS;

/** The node image of that release, by digest. */
export const KIND_NODE_IMAGE =
  "kindest/node:v1.37.0@sha256:a1ed56cfb0e7b93589bdf97c8cd566405a265939e3620fc4f5de89adff580ae5";
