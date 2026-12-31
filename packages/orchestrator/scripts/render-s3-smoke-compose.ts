import { S3_INIT_IMAGE, S3_SECRET_ENV } from "../src/pod/build.ts";
import { s3SmokeServices } from "../src/runtime/compose/render.ts";

/**
 * The compose document an object-store smoke boots:
 *
 *   node scripts/render-s3-smoke-compose.ts <bucket> > docker-compose.s3-smoke.yml
 *
 * It renders the `services.s3` containers of the pod model through the compose runtime, with
 * what a single container gets — the same images, the same entrypoints, the same hardening,
 * the same `${FACTORY_S3_SECRET_ACCESS_KEY:-}` interpolation out of a `--env-file` — so what CI
 * boots is the engine's own rendering and not a copy of it that can drift. The one thing it
 * adds is the container that OWNS the network namespace: `network_mode: service:app` means the
 * sidecars can declare no `ports:` of their own, so the published :9000 has to be the app's.
 * That stand-in reuses the already-pinned init image rather than introducing an unpinned one.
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
    ...s3SmokeServices({
      netService: "app",
      volume: "s3-data",
      buckets: [bucket],
      secret: S3_SECRET_ENV,
    }),
  };
  process.stdout.write(
    `${JSON.stringify({ name: "s3-smoke", services, volumes: { "s3-data": {} } }, null, 2)}\n`,
  );
}

main();
