import {
  S3_INIT_IMAGE,
  S3_SECRET_ENV,
  s3RootCredentialEnv,
  s3Services,
} from "../src/container/compose.js";

/**
 * The compose document an object-store smoke boots:
 *
 *   tsx scripts/render-s3-smoke-compose.ts <bucket> > docker-compose.s3-smoke.yml
 *
 * It calls `s3Services` with the arguments `composeDocument` passes on the v1
 * path — the same images, the same entrypoints, the same
 * `${FACTORY_S3_SECRET_ACCESS_KEY:-}` interpolation out of a `--env-file` —
 * so what CI boots is the engine's own rendering and not a copy of it that
 * can drift. The one thing it adds is the container that OWNS the network
 * namespace: `network_mode: service:app` means the sidecars can declare no
 * `ports:` of their own, so the published :9000 has to be the app's. That
 * stand-in reuses the already-pinned init image rather than introducing an
 * unpinned one.
 *
 * The output is JSON, which is YAML: compose reads it, and nothing
 * re-serialises the engine's rendering on the way.
 */
function main(): void {
  const bucket = process.argv[2];
  if (!bucket) throw new Error("usage: render-s3-smoke-compose.ts <bucket>");
  const services: Record<string, unknown> = {
    app: {
      image: S3_INIT_IMAGE,
      entrypoint: ["/bin/sh", "-c", "sleep infinity"],
      ports: ["9000:9000"],
    },
    ...s3Services({
      prefix: "",
      netService: "app",
      volume: "s3-data",
      buckets: [bucket],
      credentials: {
        environment: s3RootCredentialEnv(`\${${S3_SECRET_ENV}:-}`),
      },
    }),
  };
  process.stdout.write(
    `${JSON.stringify({ name: "s3-smoke", services, volumes: { "s3-data": {} } }, null, 2)}\n`,
  );
}

main();
