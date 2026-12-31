import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { parseArgs } from "node:util";
import { tempDir, assertParts } from "@clankerlabs/common/testing";
import { initHost, type InitHostOptions } from "../src/init/init-host.ts";
import { VERBS } from "../src/commands/table.ts";
import {
  gatherWhere,
  homeOf,
  renderWhere,
  type WhereInput,
} from "../src/where/where.ts";
import {
  DOCKER_RUNS,
  fail,
  fakeProbes,
  GONE,
  ok,
  podmanInfo,
  dockerInfo,
  SLOW,
  UBUNTU,
  type FakeWorld,
} from "./helpers/where-fakes.ts";

/**
 * `where`: the facts of a place, and the recommendation they give. The four reports below are GOLDENS, one
 * place each (Docker, no runtime, a Mac with no engine, a proxy with its CA): a change to a word of one is a
 * deliberate fixture update, UPDATE_GOLDEN=1 node --test packages/orchestrator/test/where.test.ts. The rest are one behaviour each.
 */

const GOLDEN_DIR = path.join(import.meta.dirname, "fixtures", "golden");

const HOSTS = [
  { host: "registry-1.docker.io", why: ["the base image's registry"] },
  { host: "cdn.playwright.dev", why: ["a download of the image"] },
  { host: "*.github.com", why: ["a pod's egress baseline"] },
];

const gather = (
  w: FakeWorld,
  hosts: WhereInput["hosts"] = { skipped: "test" },
) => gatherWhere({ probes: fakeProbes(w), hosts });

const withHosts: WhereInput["hosts"] = {
  of: "local",
  from: "profile-default",
  list: HOSTS,
};

// Proxy passwords the tests look for in every output; the URLs that carry them are built from these at run time.
const PROXY_CANARY = "PROXY-PASSWORD-LEAK-CANARY";
const PROXY_SECRET = "secret-pass";

describe("the four places, as golden reports", () => {
  const places: [string, FakeWorld, WhereInput["hosts"]][] = [
    [
      "docker",
      {
        env: { HOME: "/home/dev", DISPLAY: ":0" },
        files: { "/etc/os-release": UBUNTU },
        script: {
          ...DOCKER_RUNS,
          "docker info --format {{json .}}": ok(dockerInfo({ cgroup: "2" })),
        },
      },
      withHosts,
    ],
    [
      "no-runtime",
      {
        env: { HOME: "/home/dev", CI: "true", GITHUB_ACTIONS: "true" },
        files: { "/etc/os-release": UBUNTU },
      },
      withHosts,
    ],
    [
      "mac-no-engine",
      {
        env: { HOME: "/home/dev", DISPLAY: ":0" },
        platform: "darwin",
        arch: "arm64",
      },
      { skipped: "--skip-hosts" },
    ],
    [
      "proxy-with-ca",
      {
        env: {
          HOME: "/root",
          CLAUDE_CODE_REMOTE: "true",
          HTTPS_PROXY: `http://user:${PROXY_CANARY}@127.0.0.1:34127`,
          NO_PROXY: "localhost,127.0.0.1",
          SSL_CERT_FILE: "/root/.ccr/ca-bundle.crt",
        },
        files: {
          "/etc/os-release": UBUNTU,
          "/root/.ccr/ca-bundle.crt":
            "-----BEGIN CERTIFICATE-----\nCA-BODY-LEAK-CANARY\n",
        },
        script: {
          ...DOCKER_RUNS,
          "docker info --format {{json .}}": ok(dockerInfo({ cgroup: "1" })),
        },
        hosts: {
          "cdn.playwright.dev": { state: "refused", status: 403 },
        },
      },
      withHosts,
    ],
  ];

  for (const [name, world, hosts] of places)
    it(`${name}`, async () => {
      const report = await gather(world, hosts);
      const json = `${JSON.stringify(report, null, 2)}\n`;
      const text = `${renderWhere(report)}\n`;
      const files = [
        [path.join(GOLDEN_DIR, `where.${name}.json`), json],
        [path.join(GOLDEN_DIR, `where.${name}.txt`), text],
      ] as const;
      for (const [file, body] of files) {
        if (process.env.UPDATE_GOLDEN) fs.writeFileSync(file, body);
        assert.equal(body, fs.readFileSync(file, "utf8"));
      }
      // No credential of a proxy or a CA reaches a report.
      for (const canary of [PROXY_CANARY, "CA-BODY-LEAK-CANARY"]) {
        assert.ok(!json.includes(canary), json);
        assert.ok(!text.includes(canary), text);
      }
    });

  it("recommends the sandbox's setup in a cloud sandbox whose Docker answers, and names the proxy and Docker", async () => {
    const r = await gather(places[3]![1], places[3]![2]);
    assert.equal(r.recommendation.place, "in-place");
    const said = [r.recommendation.why, ...r.recommendation.notes].join("\n");
    assert.ok(said.includes("http://127.0.0.1:34127"), said);
    assert.ok(said.includes("HTTPS_PROXY"), said);
    assert.ok(said.includes("/root/.ccr/ca-bundle.crt"), said);
    assert.ok(said.includes("host.docker.internal"), said);
    assert.ok(said.includes("--profile docker --state ephemeral"), said);
  });

  it("recommends the sandbox's own setup where there is no runtime, and Docker nowhere", async () => {
    const r = await gather(places[1]![1], places[1]![2]);
    assertParts(r.recommendation, {
      place: "in-place",
      profile: null,
    });
    assert.ok(r.recommendation.next.join("\n").includes("hq sandbox setup"));
  });
});

const placeOf = async (w: FakeWorld) =>
  (await gather({ files: { "/etc/os-release": UBUNTU }, ...w })).recommendation;
const optionOf = async (w: FakeWorld, place: string) =>
  (await placeOf(w)).options.find((o) => o.place === place)!;

describe("the container engines", () => {
  it("tells an engine that is not installed from one that does not answer", async () => {
    const r = await gather({
      script: {
        "docker info --format {{json .}}": fail(
          1,
          "permission denied while trying to connect to the Docker daemon socket\nmore",
        ),
      },
    });
    assert.deepEqual(r.engines, [
      {
        engine: "docker",
        status: "down",
        reason:
          "permission denied while trying to connect to the Docker daemon socket",
      },
      { engine: "podman", status: "absent" },
    ]);
    assert.equal((await placeOf({ script: {} })).place, "in-place");
  });

  it("calls an engine that does not answer in time down, and never falls back to the next", async () => {
    const r = await gather({
      script: { "docker info --format {{json .}}": SLOW },
    });
    const [engine] = r.engines;
    assert.ok(engine?.status === "down");
    assert.match(engine.reason, /did not answer/);
  });

  it("proves containers run by starting one from an image already here: the smallest first, nothing pulled", async () => {
    const w = fakeProbes({
      script: DOCKER_RUNS,
      files: { "/etc/os-release": UBUNTU },
    });
    await gatherWhere({ probes: w, hosts: { skipped: "test" } });
    const run = w.calls.find((c) => c.startsWith("docker run"))!;
    assert.ok(run.includes("--pull=never"), run);
    assert.ok(run.includes("--network none"), run);
    assert.ok(run.includes("--rm"), run);
    assert.ok(run.includes("busybox:1.37"), run);
    const verbs = w.calls.map((c) => c.split(" ")[1]);
    assert.deepEqual(
      verbs.filter((v) => ["pull", "build", "create", "start"].includes(v!)),
      [],
    );
  });

  it("does not recommend Docker where a container did not start, and says why", async () => {
    const world: FakeWorld = {
      script: {
        ...DOCKER_RUNS,
        "docker run": fail(
          125,
          "docker: Error response from daemon: OCI runtime create failed: cgroup mount refused\n",
        ),
      },
    };
    const r = await gather({ files: { "/etc/os-release": UBUNTU }, ...world });
    const [engine] = r.engines;
    assert.ok(engine?.status === "answers" && engine.run.state === "failed");
    assert.match(engine.run.reason, /cgroup mount/);
    assert.equal(r.recommendation.place, "in-place");
    const got = await optionOf(world, "docker");
    assertParts(got, { status: "not-here" });
    assert.ok(got.reason.includes("did not start"), got.reason);
  });

  it("counts a missing command in the image as a started container, and a refused one as a failure", async () => {
    for (const [code, err, state] of [
      [127, 'exec: "/bin/sh": stat /bin/sh: no such file or directory', "ran"],
      [126, "exec /bin/sh: exec format error", "failed"],
      [
        127,
        'OCI runtime create failed: exec: "runc": executable file not found in $PATH',
        "failed",
      ],
      [
        127,
        'error gathering device information while adding custom device "/dev/x": no such file or directory',
        "failed",
      ],
      [
        127,
        "crun: executable file `/bin/sh` not found in $PATH: No such file or directory",
        "ran",
      ],
      [125, "mounting /proc: operation not permitted", "failed"],
    ] as const) {
      const r = await gather({
        script: { ...DOCKER_RUNS, "docker run": fail(code, err) },
      });
      const docker = r.engines[0]!;
      assert.equal(docker.status === "answers" && docker.run.state, state);
    }
  });

  it("tries a container on up to three images and stops at the first that starts", async () => {
    const w = fakeProbes({
      files: { "/etc/os-release": UBUNTU },
      script: {
        ...DOCKER_RUNS,
        "docker image ls --format {{.Repository}}:{{.Tag}}\t{{.Size}}": ok(
          "a:1\t1MB\nb:1\t2MB\nc:1\t3MB\nd:1\t4MB\n",
        ),
        "docker run": fail(125, "refused"),
      },
    });
    await gatherWhere({ probes: w, hosts: { skipped: "test" } });
    assert.equal(w.calls.filter((c) => c.startsWith("docker run")).length, 3);
  });

  it("says a container was not tried where no image is here, and still recommends Docker, saying so", async () => {
    const world: FakeWorld = {
      script: {
        ...DOCKER_RUNS,
        "docker image ls --format {{.Repository}}:{{.Tag}}\t{{.Size}}": ok(""),
      },
    };
    const rec = await placeOf(world);
    assert.equal(rec.place, "docker");
    assert.ok(rec.why.includes("a container was not tried"), rec.why);
    assert.ok(rec.why.includes("pulls nothing"), rec.why);
  });

  it("refuses Docker without compose", async () => {
    const world: FakeWorld = {
      script: {
        ...DOCKER_RUNS,
        "docker compose version --short": fail(1, "x"),
      },
    };
    const got = await optionOf(world, "docker");
    assertParts(got, { status: "not-here" });
    assert.ok(got.reason.includes("no compose plugin"), got.reason);
  });

  it("reads rootless and cgroup from Docker's own answer, and names the port a rootless Docker cannot publish", async () => {
    const world: FakeWorld = {
      files: {
        "/etc/os-release": UBUNTU,
        "/proc/sys/net/ipv4/ip_unprivileged_port_start": "1024\n",
      },
      script: {
        ...DOCKER_RUNS,
        "docker info --format {{json .}}": ok(
          dockerInfo({ rootless: true, cgroup: "2" }),
        ),
      },
    };
    const r = await gather(world);
    assertParts(r.engines[0], {
      rootless: true,
      cgroup: "2",
    });
    assert.equal(r.machine.unprivilegedPortStart, 1024);
    assert.ok(r.recommendation.notes.join("\n").includes("rootless"));
    assert.ok(r.recommendation.notes.join("\n").includes("--port <port>"));
    // The same machine with a lowered sysctl, or a rootful Docker, has no such note.
    for (const w of [
      {
        ...world,
        files: {
          ...world.files,
          "/proc/sys/net/ipv4/ip_unprivileged_port_start": "80",
        },
      },
      { ...world, script: DOCKER_RUNS },
    ])
      assert.ok(
        !(await gather(w)).recommendation.notes.join("\n").includes("rootless"),
      );
  });

  it("reads Podman's own answer, and does not take it for Docker", async () => {
    const world: FakeWorld = {
      script: {
        "podman info --format json": ok(
          podmanInfo({ rootless: true, cgroup: "v2" }),
        ),
        "podman compose version": ok("podman-compose 1.5.0\n"),
        "podman image ls --format {{.Repository}}:{{.Tag}}\t{{.Size}}": ok(
          "alpine:3.20\t7.8 MB\n",
        ),
        "podman run": ok(""),
      },
    };
    const r = await gather({ files: { "/etc/os-release": UBUNTU }, ...world });
    assert.deepEqual(r.engines[1], {
      engine: "podman",
      status: "answers",
      version: "4.9.3",
      rootless: true,
      cgroup: "2",
      compose: "podman-compose 1.5.0",
      run: { state: "ran", image: "alpine:3.20" },
    });
    const got = await optionOf(world, "docker");
    assertParts(got, { status: "not-here" });
    assert.ok(got.reason.includes("Podman 4.9.3 answers"), got.reason);
    assert.equal((await placeOf(world)).place, "in-place");
  });
});

describe("the places", () => {
  it("recommends the sandbox's setup only where apt is", async () => {
    const world: FakeWorld = { files: {} };
    assertParts(await optionOf(world, "in-place"), {
      status: "not-here",
    });
    assert.equal((await placeOf(world)).place, "none");
    assert.equal(
      (await placeOf({ files: { "/etc/os-release": "ID=alpine" } })).place,
      "none",
    );
    assert.equal(
      (
        await placeOf({
          files: { "/etc/os-release": 'ID=pop\nID_LIKE="ubuntu debian"' },
        })
      ).place,
      "in-place",
    );
  });

  it("never recommends a place that is not built, and a recommendation is at most one", async () => {
    for (const world of [
      {},
      { script: DOCKER_RUNS },
      { script: DOCKER_RUNS, files: { "/etc/os-release": UBUNTU } },
    ] as FakeWorld[]) {
      const rec = await placeOf(world);
      const marked = rec.options.filter((o) => o.status === "recommended");
      assert.equal(marked.length, rec.place === "none" ? 0 : 1);
      assert.deepEqual(
        rec.options.filter(
          (o) => o.status === "not-built" && o.place === rec.place,
        ),
        [],
      );
    }
  });
});

describe("the egress", () => {
  it("reads the standard variables, and prints a proxy without its credentials", async () => {
    const r = await gather({
      env: {
        https_proxy: `http://u:${PROXY_SECRET}@proxy.corp:3128`,
        no_proxy: "internal.corp",
        NODE_EXTRA_CA_CERTS: "/etc/corp-ca.pem",
      },
      files: { "/etc/corp-ca.pem": "pem" },
    });
    assert.deepEqual(r.egress, {
      status: "ok",
      proxy: {
        url: "http://proxy.corp:3128",
        from: "https_proxy",
        onLoopback: false,
      },
      noProxy: true,
      ca: {
        file: "/etc/corp-ca.pem",
        from: "NODE_EXTRA_CA_CERTS",
        status: "readable",
      },
    });
    assert.ok(!JSON.stringify(r).includes(PROXY_SECRET));
    assert.ok(!renderWhere(r).includes(PROXY_SECRET));
  });

  it("reports a CA file that is not there, and an environment the engine refuses, by name and never by value", async () => {
    const missing = await gather({ env: { SSL_CERT_FILE: "/gone.pem" } });
    assertParts(missing.egress, {
      ca: { status: "missing" },
    });
    assert.ok(
      missing.recommendation.notes
        .join("\n")
        .includes("/gone.pem does not exist"),
    );
    const bad = await gather(
      { env: { HTTPS_PROXY: "not a url secret-in-here" } },
      withHosts,
    );
    assert.equal(bad.egress.status, "invalid");
    assertParts(bad.hosts, { status: "skipped" });
    assert.ok(!JSON.stringify(bad).includes("secret-in-here"));
  });

  it("asks each name of the list once, through the route, and no wildcard line", async () => {
    const probes = fakeProbes({
      env: { HTTPS_PROXY: "http://127.0.0.1:3128", NO_PROXY: "10.0.0.0/8" },
    });
    const r = await gatherWhere({ probes, hosts: withHosts });
    assert.deepEqual(probes.reached.sort(), [
      "cdn.playwright.dev",
      "registry-1.docker.io",
    ]);
    assert.deepEqual(probes.routes[0], {
      proxy: "http://127.0.0.1:3128",
      noProxy: "10.0.0.0/8",
    });
    assertParts(r.hosts, {
      status: "probed",
      asked: 2,
      answering: 2,
    });
    assertParts(
      r.hosts.status === "probed" &&
        r.hosts.results.find((h) => h.host === "*.github.com")!.answer,
      { state: "unprobed" },
    );
  });

  it("names every kind of answer a host can give", async () => {
    const hosts = [
      "a.example",
      "b.example",
      "c.example",
      "d.example",
      "e.example",
      "f.example",
    ].map((host) => ({ host, why: ["x"] }));
    const r = await gather(
      {
        env: { HOME: "/h" },
        hosts: {
          "a.example": { state: "refused", status: 403 },
          "b.example": { state: "unresolved" },
          "c.example": { state: "unreachable", reason: "ECONNRESET" },
          "d.example": { state: "timeout" },
          "e.example": {
            state: "untrusted",
            reason: "SELF_SIGNED_CERT_IN_CHAIN",
          },
        },
      },
      { of: "local", from: "host-file", list: hosts },
    );
    assertParts(r.hosts, { answering: 1, asked: 6 });
    const text = renderWhere(r);
    for (const line of [
      "a.example: the proxy refused it (HTTP 403)",
      "b.example: the name does not resolve",
      "c.example: unreachable (ECONNRESET)",
      "d.example: no answer in 6 s",
      "e.example: its certificate is not trusted (SELF_SIGNED_CERT_IN_CHAIN)",
    ])
      assert.ok(text.includes(line), text);
    assert.ok(
      r.recommendation.notes
        .join("\n")
        .includes("5 of 6 hosts of `local` do not answer"),
    );
  });
});

describe("the home folder and a browser", () => {
  for (const [env, expected] of [
    [{}, { survives: "yes", marker: null }],
    [
      { CLAUDE_CODE_REMOTE: "true" },
      { survives: "no", marker: "claude-code-cloud" },
    ],
    [
      { GITHUB_ACTIONS: "true", RUNNER_ENVIRONMENT: "github-hosted" },
      { survives: "no", marker: "github-actions" },
    ],
    [
      { GITHUB_ACTIONS: "true", RUNNER_ENVIRONMENT: "self-hosted" },
      { survives: "unknown", marker: "github-actions" },
    ],
    [{ CI: "1" }, { survives: "unknown", marker: "ci" }],
    [{ CI: "false" }, { survives: "yes", marker: null }],
    [{ CLAUDE_CODE_REMOTE: "" }, { survives: "yes", marker: null }],
  ] as const)
    it(`${JSON.stringify(env)} reads as ${JSON.stringify(expected)}`, () => {
      assertParts(homeOf(env), expected);
    });

  for (const [name, w, status] of [
    ["a desktop", { platform: "darwin" as const }, "here"],
    ["a Linux display", { env: { DISPLAY: ":0" } }, "here"],
    ["a Wayland display", { env: { WAYLAND_DISPLAY: "w0" } }, "here"],
    ["no display", {}, "none"],
    [
      "an ssh session with a display",
      { env: { DISPLAY: ":0", SSH_CONNECTION: "1 2 3 4" } },
      "none",
    ],
    [
      "a sandbox with a display",
      { env: { DISPLAY: ":0", CLAUDE_CODE_REMOTE: "true" } },
      "none",
    ],
  ] as const)
    it(`${name}: a browser is ${w}`, async () => {
      assert.equal((await gather(w as FakeWorld)).browser.status, status);
    });

  it("asks the Docker host to keep its state ephemeral only where the home folder goes", async () => {
    const world: FakeWorld = { script: DOCKER_RUNS };
    assert.ok(!(await placeOf(world)).next[0]?.includes("--state ephemeral"));
    assert.ok(
      (
        await placeOf({
          ...world,
          env: { GITHUB_ACTIONS: "true", RUNNER_ENVIRONMENT: "github-hosted" },
        })
      ).next[0]?.includes("--state ephemeral"),
    );
  });
});

describe("a cloud sandbox", () => {
  const RECORD = "/var/lib/hq-sandbox/last.json";
  const files = { "/etc/os-release": UBUNTU };

  for (const [name, world, more] of [
    ["the platform's marker", { env: { CLAUDE_CODE_REMOTE: "true" } }, {}],
    ["the setup script's record", {}, { [RECORD]: "{}" }],
    [
      "the record in the folder HQ_SANDBOX_STATE names",
      { env: { HQ_SANDBOX_STATE: "/state" } },
      { "/state/last.json": "{}" },
    ],
  ] as [string, FakeWorld, Record<string, string>][])
    it(`is told by ${name}, and gets one answer whether or not a daemon is up`, async () => {
      const w = { ...world, files: { ...files, ...more } };
      const before = await gather({ ...w, script: {} });
      const after = await gather({ ...w, script: DOCKER_RUNS });
      assert.equal(before.sandbox.is, "yes");
      for (const r of [before, after])
        assert.equal(r.recommendation.place, "in-place");
      assert.equal(after.recommendation.why, before.recommendation.why);
      assert.deepEqual(after.recommendation.next, before.recommendation.next);
    });

  it("sends a session where the script has run to the script, not to a new render", async () => {
    const next = (await placeOf({ files: { ...files, [RECORD]: "{}" } })).next;
    assert.ok(next.join("\n").includes("--in <repository> <command>"));
    assert.ok(!next.join("\n").includes("--out"));
  });

  it("is not a CI runner or a machine with neither, where Docker stays first", async () => {
    const places: Record<string, string>[] = [
      {},
      { CI: "true" },
      { GITHUB_ACTIONS: "true" },
    ];
    for (const env of places) {
      const r = await gather({ env, files, script: DOCKER_RUNS });
      assert.deepEqual(r.sandbox, { is: "no" });
      assert.equal(r.recommendation.place, "docker");
    }
  });

  it("falls to Docker where the sandbox has no apt", async () => {
    const r = await gather({
      env: { CLAUDE_CODE_REMOTE: "true" },
      script: DOCKER_RUNS,
    });
    assert.equal(r.recommendation.place, "docker");
  });
});

describe("the machine", () => {
  it("names the processor the images are built for, and none for a processor they are not", async () => {
    assert.equal((await gather({ arch: "x64" })).machine.imageArch, "amd64");
    assert.equal((await gather({ arch: "arm64" })).machine.imageArch, "arm64");
    assert.equal((await gather({ arch: "riscv64" })).machine.imageArch, null);
  });

  it("reads the distribution only on Linux", async () => {
    assert.equal(
      (
        await gather({
          files: { "/etc/os-release": UBUNTU },
          platform: "darwin",
        })
      ).machine.distribution,
      null,
    );
    assert.deepEqual(
      (await gather({ files: { "/etc/os-release": UBUNTU } })).machine
        .distribution,
      { id: "ubuntu", version: "24.04", debianLike: true },
    );
  });
});

describe("it changes nothing", () => {
  it("runs only read commands, and `run` only with no pull, no network and removal at once", async () => {
    const w = fakeProbes({
      files: { "/etc/os-release": UBUNTU },
      script: {
        ...DOCKER_RUNS,
        "podman info --format json": ok(podmanInfo({})),
        "podman image ls --format {{.Repository}}:{{.Tag}}\t{{.Size}}":
          ok("alpine:3.20\t7MB\n"),
        "podman run": ok(""),
      },
    });
    await gatherWhere({ probes: w, hosts: { skipped: "t" } });
    for (const call of w.calls) {
      const [engine, verb, ...rest] = call.split(" ");
      assert.ok(["docker", "podman"].includes(engine!));
      if (verb === "run") {
        assert.deepEqual(
          ["--rm", "--pull=never", "--network", "none"].filter(
            (x) => !rest.includes(x),
          ),
          [],
        );
      } else assert.equal(["info", "compose", "image"].includes(verb!), true);
    }
    assert.equal(GONE.code, 127);
  });
});

describe("the commands a recommendation prints", () => {
  const PLACEHOLDER = {
    "<ip>": "203.0.113.7",
    "<contact>": "ops@example.com",
    "<zone>": "dev.example.com",
    "<id>": "srv",
  };

  for (const [place, world] of [
    [
      "docker",
      { script: { ...DOCKER_RUNS }, files: { "/etc/os-release": UBUNTU } },
    ],
    ["none", { platform: "darwin", arch: "arm64" }],
    ["in-place", { script: {}, files: { "/etc/os-release": UBUNTU } }],
  ] as [string, FakeWorld][])
    it(`every \`hq init host\` line of the ${place} case parses against the verb and writes a host spec`, async () => {
      const r = await gather(world);
      assert.equal(r.recommendation.place, place);
      const lines = r.recommendation.next
        .flatMap((l) => [...l.matchAll(/`hq init host ([^`]*)`/g)])
        .map((m) => m[1]!);
      if (place === "none") assert.notEqual(lines.length, 0);
      for (const line of lines) {
        const argv = line
          .split(/\s+/)
          .map((t) => PLACEHOLDER[t as keyof typeof PLACEHOLDER] ?? t);
        const { values } = parseArgs({
          args: argv,
          options: Object.fromEntries(
            Object.entries(VERBS["init host"]!.options).map(([k, v]) => [k, v]),
          ),
          strict: true,
        });
        const dir = tempDir("where-next-");
        try {
          const done = initHost({
            ...(values as unknown as InitHostOptions),
            dir,
          });
          assert.deepEqual(done.errors, []);
          assert.equal(done.ok, true);
        } finally {
          fs.rmSync(dir, { recursive: true, force: true });
        }
      }
    });
});
