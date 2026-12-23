import {
  REDIS_IMAGE,
  REDIS_REST_IMAGE,
  S3_BINARY,
  S3_IMAGE,
} from "../../pod/build.js";

/**
 * The images and the release a sandbox's services are, which are the pod's: `sandbox setup --pins` prints
 * them as shell assignments for the setup script to read when it starts the services. The committed
 * script carries none, so a pin moves in one place and no digest sits under `.hq/`.
 */
export function servicePins(): [string, string][] {
  const sum = (digest: string): string => digest.replace(/^sha256:/, "");
  return [
    ["HQ_REDIS_IMAGE", REDIS_IMAGE],
    ["HQ_REDIS_REST_IMAGE", REDIS_REST_IMAGE],
    ["HQ_S3_IMAGE", S3_IMAGE],
    ["S3_VERSION", S3_BINARY.version],
    ["S3_SUM_x86_64", sum(S3_BINARY.sha256.x86_64)],
    ["S3_SUM_arm64", sum(S3_BINARY.sha256.arm64)],
  ];
}
