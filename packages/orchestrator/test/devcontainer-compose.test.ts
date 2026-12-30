import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { containerPaths, podPaths } from "../src/container/layout.js";
import {
  purgeVolumesScript,
  rejoinScript,
} from "../src/container/lifecycle.js";
import { parseStorage } from "../src/container/storage.js";
import {
  envLines,
  loadComposeFiles,
  readCompose,
  shellWords,
} from "../src/devcontainer/compose.js";
import { withService } from "../src/devcontainer/ordinary.js";
import { readDevcontainer } from "../src/devcontainer/read.js";
import { planContainer, planPod } from "../src/plan.js";
import {
  buildContainerModel,
  buildPodModel,
  podFixedMemoryMib,
} from "../src/pod/build.js";
import type { PodModel } from "../src/pod/model.js";
import { composeDocument } from "../src/runtime/compose/render.js";
import { fleetCrossCheck } from "../src/validate.js";
import { acmeHost, memberFile, podRead } from "./helpers/pod-read.js";

/**
 * `dockerComposeFile`: the compose file's other services are read, and run beside the dev container in its
 * network, each found under its own name.
 */
const FILE = ".devcontainer/devcontainer.json";
const AT = ".devcontainer/compose.yml";

const read = (
  compose: string,
  over: Record<string, unknown> = {},
  more: Record<string, string | null> = {},
) =>
  readCompose(
    { dockerComposeFile: "compose.yml", service: "app", ...over },
    {
      file: FILE,
      files: new Map(Object.entries({ [AT]: compose, ...more })),
      project: "notes",
      imageFor: (s) => `built/${s}`,
    },
  );
const APP = "services:\n  app: { image: python }\n";
const only = (compose: string, more?: Record<string, string>) => {
  const r = read(compose, {}, more);
  expect(r.errors).toEqual([]);
  expect(r.services).toHaveLength(1);
  return { s: r.services[0]!, warnings: r.warnings };
};

describe("the compose file's services", () => {
  it("are what runs beside `service`: image, command, environment, volumes, health, ceiling", () => {
    const { s, warnings } = only(
      `${APP}  db:
    image: postgres:\${PG:-16}
    command: postgres -c 'max_connections = 50'
    user: "999"
    working_dir: /srv
    env_file: db.env
    environment: ["POSTGRES_USER=me", "COST=$$5", NOWHERE]
    volumes: ["data:/var/lib/postgresql/data", "conf:/etc/pg:ro", "/scratch"]
    healthcheck: { test: [CMD, pg_isready, -U, my user], interval: 1m30s, retries: 7 }
    deploy: { resources: { limits: { memory: 1.5g } } }
volumes: { data: , conf: }
`,
      { ".devcontainer/db.env": "# a comment\nPOSTGRES_PASSWORD='a b'\n" },
    );
    expect(warnings).toEqual([]);
    expect(s).toEqual({
      name: "db",
      image: "postgres:16",
      command: ["postgres", "-c", "max_connections = 50"],
      user: "999",
      workdir: "/srv",
      env: { POSTGRES_PASSWORD: "a b", POSTGRES_USER: "me", COST: "$5" },
      volumes: [
        { name: "data", target: "/var/lib/postgresql/data" },
        { name: "conf", target: "/etc/pg", readOnly: true },
        { name: "db-scratch", target: "/scratch" },
      ],
      ports: [5432],
      memoryMib: 1536,
      health: {
        command: "pg_isready -U 'my user'",
        intervalSeconds: 90,
        retries: 7,
      },
      dependsOn: [],
    });
  });

  it("take their values from the `.env` beside the compose file, and say the one that is nowhere", () => {
    const r = read(
      `${APP}  db: { image: "x:\${TAG}", environment: { A: "\${GONE}", B: "\${TAG:+yes}" } }\n`,
      {},
      { ".devcontainer/.env": "export TAG=2 # why\n" },
    );
    expect(r.services[0]).toMatchObject({
      image: "x:2",
      env: { A: "", B: "yes" },
    });
    expect(r.warnings.join()).toMatch(/`GONE`.*it is empty/);
    expect(
      read(`${APP}  db: { image: "x:\${TAG:?say it}" }\n`).errors.join(),
    ).toMatch(/`TAG`.*say it/);
  });

  it("run unless a profile holds them back; `runServices` names others, and what they need comes along, first", () => {
    const file = `${APP}  web: { image: a, depends_on: { db: { condition: service_healthy } } }
  db: { image: postgres, healthcheck: { test: pg_isready } }
  admin: { image: b, profiles: [tools] }
`;
    const names = (over?: Record<string, unknown>) =>
      read(file, over).services.map((s) => s.name);
    expect(names()).toEqual(["db", "web"]);
    expect(names({ runServices: ["web"] })).toEqual(["db", "web"]);
    expect(names({ runServices: ["admin"] })).toEqual(["admin"]);
    expect(names({ runServices: [] })).toEqual([]);
    expect(read(file).services[1]!.dependsOn).toEqual([
      { name: "db", until: "healthy" },
    ]);
    expect(
      read(
        `${APP}  a: { image: a, depends_on: [b] }\n  b: { image: b, depends_on: [a] }\n`,
      ).errors.join(),
    ).toMatch(/in a circle/);
  });

  it("of several files are joined, the later over the earlier", () => {
    const r = read(
      `${APP}  db: { image: a, environment: { A: "1", B: "1" }, expose: ["1"] }\n`,
      { dockerComposeFile: ["compose.yml", "../more.yml"] },
      {
        "more.yml":
          "services:\n  db: { image: b, environment: [B=2], expose: ['2'] }\n",
      },
    );
    expect(r.services[0]).toMatchObject({
      image: "b",
      env: { A: "1", B: "2" },
      ports: [1, 2],
    });
  });

  it("with a `build` run the image `hq devcontainer build` makes", () => {
    expect(only(`${APP}  jobs: { build: ./jobs }\n`).s.image).toBe(
      "built/jobs",
    );
    expect(withService("ghcr.io/acme/notes-dev:latest", "My_Jobs")).toBe(
      "ghcr.io/acme/notes-dev-my-jobs:latest",
    );
    expect(withService("localhost:5000/dev", "jobs")).toBe(
      "localhost:5000/dev-jobs",
    );
  });

  it("what a pod does not take is said, never dropped in silence", () => {
    const { s, warnings } = only(
      `${APP}  db: { image: x, privileged: true, shm_size: 1g, env_file: gone.env, volumes: ["./init:/init", "kept:/d"] }
volumes: { kept: { external: true } }
`,
    );
    expect(s.volumes).toEqual([{ name: "kept", target: "/d" }]);
    const said = warnings.join("\n");
    expect(said).toMatch(/`privileged` is not granted/);
    expect(said).toMatch(/gone\.env, which is not in the repository/);
    expect(said).toMatch(/\.devcontainer\/init is copied into its image/);
    expect(said).toMatch(/kept is `external`/);
  });

  it("come from what the file includes and extends, each path read from the file that wrote it", () => {
    const { s } = only(
      `include: [../infra/db.yml]\nservices:\n  app: { image: python }\n`,
      {
        "infra/db.yml": `services:
  db:
    extends: { file: common/base.yml, service: base }
    image: "postgres:\${PG:-\${FALLBACK:-16}}"
    env_file: db.env
`,
        "infra/db.env": "A=1\n",
        "infra/common/base.yml": `services:
  root: { environment: { B: "2" }, volumes: ["./init:/init"] }
  base: { extends: root, mem_limit: 256m }
`,
      },
    );
    expect(s).toMatchObject({
      name: "db",
      image: "built/db",
      env: { A: "1", B: "2" },
      memoryMib: 256,
      ports: [5432],
    });
    const r = read(
      `include: [../infra/db.yml]\nservices:\n  app: { image: python }\n`,
      {},
      { "infra/db.yml": 'services:\n  db: { image: "pg:${A:-${B:-16}}" }\n' },
    );
    expect(r.services[0]!.image).toBe("pg:16");
    expect(read(`${APP}  a: { extends: a, image: x }\n`).errors.join()).toMatch(
      /`a` extends itself/,
    );
  });

  it("two on one port, no such service, no image and a missing file are errors with the name in them", () => {
    expect(
      read(
        `${APP}  a: { image: postgres }\n  b: { image: postgis/postgis }\n`,
      ).errors.join(),
    ).toMatch(/`b` and `a` both listen on 5432/);
    expect(read(APP, { service: "web" }).errors.join()).toMatch(
      /`service` must name.*\(app\)/,
    );
    expect(read(`${APP}  a: {}\n`).errors.join()).toMatch(/no `image`/);
    expect(read(APP, { dockerComposeFile: "other.yml" }).errors.join()).toMatch(
      /\.devcontainer\/other\.yml is not in the repository/,
    );
    expect(read("services: [").errors.join()).toMatch(/not valid YAML/);
  });

  it("words and env files are read as the tools that own them read them", () => {
    expect(shellWords(`a "b c" d\\ e 'f"g' h"i j"k ""`)).toEqual([
      "a",
      "b c",
      "d e",
      'f"g',
      "hi jk",
      "",
    ]);
    expect(envLines("A=1\n#B=2\n C = 'x # y' # z\nnot a line\nD=\n")).toEqual({
      A: "1",
      C: "x # y",
      D: "",
    });
  });
});

describe("the files it reads", () => {
  const text = JSON.stringify({
    dockerComposeFile: "../compose.yml",
    service: "app",
  });
  const inRepo: Record<string, string> = {
    "compose.yml": `${APP}  db: { image: x, env_file: [{ path: conf/db.env, required: false }] }\n`,
    "conf/db.env": "A=1\n",
  };

  it("are the compose files, the `.env` beside the first and every `env_file`", async () => {
    const asked: string[] = [];
    const files = await loadComposeFiles(text, FILE, async (p) => {
      asked.push(p);
      return inRepo[p] ?? null;
    });
    expect(asked.sort()).toEqual([".env", "compose.yml", "conf/db.env"]);
    expect(files!.get(".env")).toBeNull();
    await expect(
      loadComposeFiles('{ "image": "x" }', FILE, async () => null),
    ).resolves.toBeUndefined();
  });

  it("of a folder of this machine are read from it", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hq-compose-"));
    fs.mkdirSync(path.join(dir, "conf"));
    for (const [p, t] of Object.entries(inRepo))
      fs.writeFileSync(path.join(dir, p), t);
    const files = (await loadComposeFiles(text, path.join(dir, FILE)))!;
    expect(files.get(path.join(dir, "conf/db.env"))).toBe("A=1\n");
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

const NOTES = `services:
  app:
    build: .
    command: sleep infinity
    network_mode: service:db
    ports: ["8000:8000"]
    environment: { DATABASE_URL: "postgresql://db:5432/notes" }
  db:
    image: postgres:16-alpine
    volumes: ["data:/var/lib/postgresql/data"]
    environment: { POSTGRES_PASSWORD: dev }
  jobs: { build: ./jobs, depends_on: [db] }
volumes: { data: }
`;

describe("the dev-container file around it", () => {
  const file = (over: Record<string, unknown> = {}) =>
    readDevcontainer(
      { dockerComposeFile: "compose.yml", service: "app", ...over },
      {
        label: FILE,
        hostRef: "./hosts/dev-host.yml",
        repo: { url: "https://github.com/acme/notes" },
        path: FILE,
        files: new Map([[AT, NOTES]]),
      },
    );

  it("has the app's environment and ports from the compose file, and the other services beside it", () => {
    const r = file();
    if (!r.ok) throw new Error(r.errors.join("\n"));
    expect(r.manifest.env.static).toMatchObject({
      DATABASE_URL: "postgresql://db:5432/notes",
    });
    expect(Object.values(r.manifest.ports).map((p) => p.port)).toEqual([8000]);
    expect(r.manifest.services.compose!.map((s) => [s.name, s.image])).toEqual([
      ["db", "postgres:16-alpine"],
      ["jobs", "ghcr.io/acme/notes-dev-jobs:latest"],
    ]);
  });

  it("keeps `db:5432` for the service, and refuses a built-in service on the same port", () => {
    const r = file({ forwardPorts: [3000, "db:5432"] });
    if (!r.ok) throw new Error(r.errors.join("\n"));
    expect(Object.values(r.manifest.ports).map((p) => p.port)).toEqual([3000]);
    const clash = file({
      customizations: { orchestrator: { services: { postgres: {} } } },
    });
    expect(clash.ok ? "" : clash.errors.join()).toMatch(
      /`db` and `customizations\.orchestrator\.services\.postgres` both listen on 5432/,
    );
  });
});

describe("where there is no pod", () => {
  it("the reader says that the other containers do not run there", () => {
    const r = readDevcontainer(
      { dockerComposeFile: "compose.yml", service: "app" },
      {
        label: FILE,
        hostRef: "./hosts/in-place.yml",
        repo: { name: "notes" },
        noImage: true,
      },
    );
    expect(r.ok && r.warnings.join()).toMatch(/run in a pod, not here/);
  });
});

describe("the pod that runs it", () => {
  const entry = (name: string, port: number, over = {}) => ({
    slug: `acme/${name}`,
    text: memberFile(
      port,
      name,
      { dockerComposeFile: "compose.yml", service: "app" },
      // An isolated member's only way out is the pod's egress proxy.
      "isolated" in over ? { egress: { proxy: { enabled: true } } } : {},
    ),
    files: { [AT]: NOTES },
    ...over,
  });
  const manifestOf = (r: ReturnType<typeof podRead>["repos"][number]) => {
    if (r.kind !== "container" || r.devcontainer.status !== "resolved")
      throw new Error(`${r.slug} did not resolve`);
    return r.devcontainer.manifest;
  };
  const services = (model: PodModel) =>
    model.containers.filter((c) => c.role === "service");
  type Doc = {
    services: Record<
      string,
      { network_mode?: string; extra_hosts?: string[]; volumes?: string[] }
    >;
  };

  it("a container alone owns the network its services join, and finds each by name on loopback", () => {
    const manifest = manifestOf(podRead([entry("notes", 8000)]).repos[0]!);
    const spec = acmeHost();
    const plan = planContainer(manifest, spec, "alice", "acme.example");
    const model = buildContainerModel({
      plan,
      manifest,
      containerDir: containerPaths(spec, plan.project).dir,
      reservedNames: [],
    });
    expect(services(model).map((c) => [c.name, c.network])).toEqual([
      ["svc-db", { mode: "join", owner: "app" }],
      ["svc-jobs", { mode: "join", owner: "app" }],
    ]);
    expect(model.containers[0]!.loopbackNames).toEqual(["db", "jobs"]);
    expect(services(model)[1]!.dependsOn).toEqual([
      { name: "svc-db", until: "started" },
    ]);
    expect(model.volumes).toContain("svc_data");
    // Every volume a purge deletes is one the plan lists.
    expect(plan.volumes).toEqual(expect.arrayContaining([...model.volumes]));
    const doc = composeDocument(model) as Doc;
    expect(doc.services.app!.extra_hosts).toEqual([
      "db:127.0.0.1",
      "jobs:127.0.0.1",
    ]);
    expect(doc.services["svc-db"]!.network_mode).toBe("service:app");
    expect(podFixedMemoryMib([manifest], false)).toBe(
      podFixedMemoryMib([{ services: {} }], false) + 2048,
    );
  });

  const pod = (entries: ReturnType<typeof entry>[]) => {
    const r = podRead(entries, { pod: { default: entries[0]!.slug } });
    const spec = acmeHost();
    const planned = planPod(r, "alice", spec);
    const paths = podPaths(spec, planned.project);
    return {
      planned,
      model: buildPodModel({
        pod: planned,
        paths,
        netEnvNames: [],
        members: planned.members.map((m) => ({
          member: m,
          manifest: manifestOf(r.repos.find((x) => x.slug === m.slug)!),
          paths: paths.member(m.service),
          reservedNames: [],
        })),
      }),
    };
  };

  it("in a pod of several, they join the shared network and carry the member's name; an isolated member keeps its own", () => {
    const { planned, model } = pod([entry("notes", 8000)]);
    const svc = planned.members[0]!.service;
    expect(services(model).map((c) => [c.name, c.network])).toEqual([
      [`${svc}-svc-db`, { mode: "join", owner: "net" }],
      [`${svc}-svc-jobs`, { mode: "join", owner: "net" }],
    ]);
    expect(
      model.containers.find((c) => c.name === "net")!.loopbackNames,
    ).toEqual(["db", "jobs"]);
    expect(planned.volumes).toContain(`${svc}-svc_data`);

    const apart = pod([
      entry("shop", 8001),
      entry("notes", 8000, { isolated: true }),
    ]);
    const own = apart.planned.members.find(
      (m) => m.slug === "acme/notes",
    )!.service;
    const owner = apart.model.containers.find((c) => c.name === own)!;
    expect(owner.loopbackNames).toEqual(["db", "jobs"]);
    expect(
      services(apart.model).map((c) => (c.network as { owner: string }).owner),
    ).toEqual(["net", "net", own, own]);
  });

  it("two members whose services listen on one port are refused, unless one is isolated", () => {
    const check = (over = {}) =>
      fleetCrossCheck(
        podRead([entry("notes", 8000), entry("shop", 8001, over)], {
          pod: { default: "acme/notes" },
        }),
        [],
      ).join("\n");
    expect(check()).toMatch(
      /acme\/shop: a service of its compose file listens on 5432, which acme\/notes uses too/,
    );
    expect(check({ isolated: true })).not.toMatch(/listens on 5432/);
  });
});

describe("removing it", () => {
  it("a purge after a teardown takes the volumes that were kept, and leaves a shared cache", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hq-purge-"));
    fs.writeFileSync(
      path.join(dir, "docker"),
      `#!/bin/sh
case "$2 $5" in
  "ls label=hq.pod=me-notes") printf 'me-notes_repo-data\\nme-notes_svc_data\\n' ;;
  "ls label=com.docker.compose.project=me-notes") printf 'hq-cache-pnpm\\nme-notes_repo-data\\n' ;;
esac
`,
      { mode: 0o755 },
    );
    const r = spawnSync("bash", ["-euc", purgeVolumesScript("me-notes")], {
      encoding: "utf8",
      env: { PATH: `${dir}:${process.env.PATH}` },
    });
    fs.rmSync(dir, { recursive: true, force: true });
    expect(r.stdout.trim().split("\n")).toEqual([
      "removed volume me-notes_repo-data",
      "removed volume me-notes_svc_data",
    ]);
  });

  it("the volumes of a repository that left the pod are found by its name", () => {
    const held = parseStorage(
      "storage=p_web-repo-data\nstorage=p_web-svc_data\nstorage=p_web-svc-x-svc_d-b\nstorage-done=1\n",
      "p",
    );
    expect(Object.fromEntries(held)).toEqual({
      web: ["p_web-repo-data", "p_web-svc_data"],
      "web-svc-x": ["p_web-svc-x-svc_d-b"],
    });
  });
});

const hasJq = spawnSync("jq", ["--version"]).status === 0;
const jqIt = hasJq ? it : it.skip;

describe("starting them", () => {
  const ENTRYPOINT = path.join(
    __dirname,
    "..",
    "..",
    "..",
    "images",
    "entrypoint.sh",
  );

  jqIt(
    "the repository's first commands wait until each answers, and one that never does is said",
    async () => {
      const server = net.createServer((s) => s.end());
      await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
      const port = (server.address() as net.AddressInfo).port;
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hq-wait-"));
      const manifest = path.join(dir, "manifest.json");
      fs.writeFileSync(
        manifest,
        JSON.stringify({
          services: {
            compose: [
              { name: "up", ports: [port] },
              { name: "gone", ports: [1] },
            ],
          },
        }),
      );
      const r = spawnSync(
        "bash",
        ["-c", `. '${ENTRYPOINT}'\nwait_compose_services; echo "rc=$?"`],
        {
          encoding: "utf8",
          env: {
            PATH: process.env.PATH ?? "/usr/bin:/bin",
            FACTORY_ENTRYPOINT_SOURCED: "1",
            FACTORY_MANIFEST: manifest,
            COMPOSE_WAIT: "1",
          },
        },
      );
      server.close();
      fs.rmSync(dir, { recursive: true, force: true });
      expect(r.stdout).toContain("rc=0");
      expect(r.stdout + r.stderr).toMatch(
        /the service gone does not answer on 1 yet/,
      );
      expect(r.stdout + r.stderr).not.toMatch(/the service up/);
    },
  );

  it("a container left in the network of a stopped owner is started again, and only that one", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hq-rejoin-"));
    fs.writeFileSync(
      path.join(dir, "docker"),
      `#!/bin/sh
case "$1" in
  inspect) echo 7 ;;
  exec) case "$2" in *old*) echo net:1 ;; *) echo net:2 ;; esac ;;
  restart) echo "restarted $2" >&2 ;;
esac
`,
      { mode: 0o755 },
    );
    const r = spawnSync("sh", ["-c", rejoinScript("app", ["old", "new"])], {
      encoding: "utf8",
      env: { PATH: `${dir}:${process.env.PATH}` },
    });
    fs.rmSync(dir, { recursive: true, force: true });
    expect(r.stderr).toBe("restarted old\n");
    expect(r.stdout).toContain("old joins the network of app again");
  });
});
