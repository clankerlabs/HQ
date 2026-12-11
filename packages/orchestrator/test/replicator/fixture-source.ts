// A made-up source repository for the gate's tests: the files its names are derived from. The names are
// invented (an organisation `initech`, a fleet, a host, a house set), so no test names a real one.
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const SOURCE_FILES = {
  "replica.json": JSON.stringify({
    engineRepository: "initech/CoreKit",
    imageNamespace: "ghcr.io/initech",
    docsUrl: "https://initech.io/docs/",
    schemaBase: "https://initech.io/schema",
    defaultApiOrigin: "https://api.initech.io",
    brand: { name: "INITECH.IO", package: "corekit" },
    standardSets: ["standards"],
  }),
  "standards/base.json": JSON.stringify({
    id: "base",
    values: { node: { default: "node-22" } },
  }),
  "standards/house.json": JSON.stringify({
    id: "house",
    extends: "base",
    values: {
      stateAccount: { default: "0123456789abcdef0123456789abcdef" },
      hostApp: { default: "initech-stateapp" },
      hostStage: { default: "dev-host" },
    },
  }),
  "replicas/hq.json": JSON.stringify({
    version: 1,
    export: [],
    exclude: ["standards/house.json"],
    replace: {},
    gate: { shapes: "warn", allow: [] },
  }),
  ".hq/factory.yml": `version: 1
host: ./hosts/prod.yml
pod:
  default: initech/portal
repos:
  - url: https://github.com/initech/billing
    ref: main
    access:
      github:
        org: initech
      ssh:
        users:
          peterg:
            sshid: pg
    allow:
      egressSecrets:
        API_KEY: [api.example.com, "*.initech.dev"]
  - url: https://github.com/initech/initech-ledger
`,
  ".hq/hosts/prod.yml": `id: prod
namePrefix: initech-prod
ingress:
  accountId: fedcba9876543210fedcba9876543210
dns:
  zones: [initech.net]
state:
  orchestrator:
    app: initech-state
gateway:
  host: api.initech.net
`,
  "orchestrator.config.ts": `export default {
  site: "initech-pages",
  notify: ["ops@initech.io"],
  generic: "some-other-name",
};
`,
  "docs/legacy.md": "The old tool lives in initech/legacy-tool.\n",
};

/** A source repository in a temp folder, with `extra` files added (or replaced) over the standard ones. */
export function fixtureSource(extra = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "cn-source-"));
  for (const [p, c] of Object.entries({ ...SOURCE_FILES, ...extra })) {
    mkdirSync(path.dirname(path.join(dir, p)), { recursive: true });
    writeFileSync(path.join(dir, p), c);
  }
  return dir;
}
