import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { parseArgs } from "node:util";
import { initHost, type InitHostOptions } from "../src/init-host.js";
import { VERBS } from "../src/verbs.js";
import {
  gatherWhere,
  homeOf,
  renderWhere,
  type WhereInput,
} from "../src/where.js";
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
} from "./helpers/where-fakes.js";

/**
 * `where`: the facts of a place, and the recommendation they give. The four reports below are GOLDENS, one
 * place each (Docker, no runtime, a cluster only, a proxy with its CA): a change to a word of one is a
 * deliberate fixture update, UPDATE_GOLDEN=1 pnpm exec jest where. The rest are one behaviour each.
 */

const GOLDEN_DIR = path.join(__dirname, "fixtures", "golden");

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
  const KUBECONFIG = [
    "current-context: prod",
    "contexts:",
    "  - name: prod",
    "    context: { cluster: prod-cluster, user: me }",
    "clusters:",
    "  - name: prod-cluster",
    "    cluster: { server: 'https://203.0.113.7:6443' }",
    "users:",
    "  - name: me",
    "    user: { token: KUBE-TOKEN-LEAK-CANARY }",
  ].join("\n");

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
      "kube-only",
      {
        env: { HOME: "/home/dev", DISPLAY: ":0" },
        files: {
          "/home/dev/.kube/config": KUBECONFIG,
        },
        api: {
          "https://203.0.113.7:6443": { state: "answers", status: 401 },
        },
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

  it.each(places)("%s", async (name, world, hosts) => {
    const report = await gather(world, hosts);
    const json = `${JSON.stringify(report, null, 2)}\n`;
    const text = `${renderWhere(report)}\n`;
    const files = [
      [path.join(GOLDEN_DIR, `where.${name}.json`), json],
      [path.join(GOLDEN_DIR, `where.${name}.txt`), text],
    ] as const;
    for (const [file, body] of files) {
      if (process.env.UPDATE_GOLDEN) fs.writeFileSync(file, body);
      expect(body).toBe(fs.readFileSync(file, "utf8"));
    }
    // No credential of a proxy, a kubeconfig or a CA reaches a report.
    for (const canary of [
      PROXY_CANARY,
      "KUBE-TOKEN-LEAK-CANARY",
      "CA-BODY-LEAK-CANARY",
    ]) {
      expect(json).not.toContain(canary);
      expect(text).not.toContain(canary);
    }
  });

  it("recommends the sandbox's setup in a cloud sandbox whose Docker answers, and names the proxy and Docker", async () => {
    const r = await gather(places[3]![1], places[3]![2]);
    expect(r.recommendation.place).toBe("in-place");
    const said = [r.recommendation.why, ...r.recommendation.notes].join("\n");
    expect(said).toContain("http://127.0.0.1:34127");
    expect(said).toContain("HTTPS_PROXY");
    expect(said).toContain("/root/.ccr/ca-bundle.crt");
    expect(said).toContain("host.docker.internal");
    expect(said).toContain("--profile docker --state ephemeral");
  });

  it("recommends the sandbox's own setup where there is no runtime, and Docker nowhere", async () => {
    const r = await gather(places[1]![1], places[1]![2]);
    expect(r.recommendation).toMatchObject({
      place: "in-place",
      profile: null,
    });
    expect(r.recommendation.next.join("\n")).toContain("hq sandbox setup");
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
    expect(r.engines).toEqual([
      {
        engine: "docker",
        status: "down",
        reason:
          "permission denied while trying to connect to the Docker daemon socket",
      },
      { engine: "podman", status: "absent" },
    ]);
    expect((await placeOf({ script: {} })).place).toBe("in-place");
  });

  it("calls an engine that does not answer in time down, and never falls back to the next", async () => {
    const r = await gather({
      script: { "docker info --format {{json .}}": SLOW },
    });
    expect(r.engines[0]).toMatchObject({
      status: "down",
      reason: expect.stringContaining("did not answer"),
    });
  });

  it("proves containers run by starting one from an image already here: the smallest first, nothing pulled", async () => {
    const w = fakeProbes({
      script: DOCKER_RUNS,
      files: { "/etc/os-release": UBUNTU },
    });
    await gatherWhere({ probes: w, hosts: { skipped: "test" } });
    const run = w.calls.find((c) => c.startsWith("docker run"))!;
    expect(run).toContain("--pull=never");
    expect(run).toContain("--network none");
    expect(run).toContain("--rm");
    expect(run).toContain("busybox:1.37");
    const verbs = w.calls.map((c) => c.split(" ")[1]);
    expect(
      verbs.filter((v) => ["pull", "build", "create", "start"].includes(v!)),
    ).toEqual([]);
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
    expect(r.engines[0]).toMatchObject({
      status: "answers",
      run: { state: "failed", reason: expect.stringContaining("cgroup mount") },
    });
    expect(r.recommendation.place).toBe("in-place");
    expect(await optionOf(world, "docker")).toMatchObject({
      status: "not-here",
      reason: expect.stringContaining("did not start"),
    });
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
      expect(docker.status === "answers" && docker.run.state).toBe(state);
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
    expect(w.calls.filter((c) => c.startsWith("docker run"))).toHaveLength(3);
  });

  it("says a container was not tried where no image is here, and still recommends Docker, saying so", async () => {
    const world: FakeWorld = {
      script: {
        ...DOCKER_RUNS,
        "docker image ls --format {{.Repository}}:{{.Tag}}\t{{.Size}}": ok(""),
      },
    };
    const rec = await placeOf(world);
    expect(rec.place).toBe("docker");
    expect(rec.why).toContain("a container was not tried");
    expect(rec.why).toContain("pulls nothing");
  });

  it("refuses Docker without compose", async () => {
    const world: FakeWorld = {
      script: {
        ...DOCKER_RUNS,
        "docker compose version --short": fail(1, "x"),
      },
    };
    expect(await optionOf(world, "docker")).toMatchObject({
      status: "not-here",
      reason: expect.stringContaining("no compose plugin"),
    });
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
    expect(r.engines[0]).toMatchObject({ rootless: true, cgroup: "2" });
    expect(r.machine.unprivilegedPortStart).toBe(1024);
    expect(r.recommendation.notes.join("\n")).toContain("rootless");
    expect(r.recommendation.notes.join("\n")).toContain("--port <port>");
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
      expect((await gather(w)).recommendation.notes.join("\n")).not.toContain(
        "rootless",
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
    expect(r.engines[1]).toEqual({
      engine: "podman",
      status: "answers",
      version: "4.9.3",
      rootless: true,
      cgroup: "2",
      compose: "podman-compose 1.5.0",
      run: { state: "ran", image: "alpine:3.20" },
    });
    expect(await optionOf(world, "docker")).toMatchObject({
      status: "not-here",
      reason: expect.stringContaining("Podman 4.9.3 answers"),
    });
    expect((await placeOf(world)).place).toBe("in-place");
  });
});

describe("the places", () => {
  it("offers kind where Docker runs on cgroup v2, and says this release does not build it", async () => {
    const world: FakeWorld = {
      script: {
        ...DOCKER_RUNS,
        "docker info --format {{json .}}": ok(dockerInfo({ cgroup: "2" })),
      },
    };
    expect(await optionOf(world, "kind")).toMatchObject({
      status: "not-built",
      reason: expect.stringContaining("not built in this release"),
    });
    expect((await placeOf(world)).place).toBe("docker");
  });

  it("refuses kind on cgroup v1, with the reason", async () => {
    const world: FakeWorld = {
      script: {
        ...DOCKER_RUNS,
        "docker info --format {{json .}}": ok(dockerInfo({ cgroup: "1" })),
      },
    };
    expect(await optionOf(world, "kind")).toMatchObject({
      status: "not-here",
      reason: expect.stringContaining("cgroup v2"),
    });
  });

  it("recommends the sandbox's setup only where apt is", async () => {
    const world: FakeWorld = { files: {} };
    expect(await optionOf(world, "in-place")).toMatchObject({
      status: "not-here",
    });
    expect((await placeOf(world)).place).toBe("none");
    expect(
      (await placeOf({ files: { "/etc/os-release": "ID=alpine" } })).place,
    ).toBe("none");
    expect(
      (
        await placeOf({
          files: { "/etc/os-release": 'ID=pop\nID_LIKE="ubuntu debian"' },
        })
      ).place,
    ).toBe("in-place");
  });

  it("never recommends a place that is not built, and a recommendation is at most one", async () => {
    for (const world of [
      {},
      { script: DOCKER_RUNS },
      { script: DOCKER_RUNS, files: { "/etc/os-release": UBUNTU } },
    ] as FakeWorld[]) {
      const rec = await placeOf(world);
      const marked = rec.options.filter((o) => o.status === "recommended");
      expect(marked.length).toBe(rec.place === "none" ? 0 : 1);
      expect(
        rec.options.filter(
          (o) => o.status === "not-built" && o.place === rec.place,
        ),
      ).toEqual([]);
    }
  });
});

describe("the cluster", () => {
  const config = (extra = "") =>
    [
      "current-context: a",
      "contexts: [{ name: a, context: { cluster: c1 } }]",
      "clusters: [{ name: c1, cluster: { server: 'https://k.example:6443/base' } }]",
      extra,
    ].join("\n");

  it("asks the context's server anonymously, by its origin, and says what answered", async () => {
    const probes = fakeProbes({
      env: { HOME: "/h" },
      files: { "/h/.kube/config": config() },
      api: { "https://k.example:6443": { state: "answers", status: 200 } },
    });
    const r = await gatherWhere({ probes, hosts: { skipped: "t" } });
    expect(r.kubernetes).toEqual({
      status: "reachable",
      file: "/h/.kube/config",
      context: "a",
      server: "https://k.example:6443",
      answered: 200,
    });
  });

  it("merges the files of KUBECONFIG as kubectl does", async () => {
    const probes = fakeProbes({
      env: { KUBECONFIG: "/a:/b" },
      files: {
        "/a": "clusters: [{ name: c1, cluster: { server: 'https://k.example:6443' } }]",
        "/b": "current-context: a\ncontexts: [{ name: a, context: { cluster: c1 } }]",
      },
      api: { "https://k.example:6443": { state: "answers", status: 403 } },
    });
    expect(
      (await gatherWhere({ probes, hosts: { skipped: "t" } })).kubernetes,
    ).toMatchObject({ status: "reachable", file: "/a", answered: 403 });
  });

  it.each([
    ["no file", {}, { KUBECONFIG: "/nope" }, "none"],
    ["not YAML", { "/k": "a: [" }, { KUBECONFIG: "/k" }, "unreadable"],
    [
      "no current context",
      { "/k": "contexts: []" },
      { KUBECONFIG: "/k" },
      "unreadable",
    ],
    [
      "a context with no cluster",
      { "/k": "current-context: a\ncontexts: [{ name: a }]" },
      { KUBECONFIG: "/k" },
      "unreadable",
    ],
    ["no answer", { "/k": config() }, { KUBECONFIG: "/k" }, "unreachable"],
  ])("%s", async (_name, files, env, status) => {
    const r = await gather({ files: files as Record<string, string>, env });
    expect(r.kubernetes.status).toBe(status);
  });

  it("reaches the API by the same route the engine takes: the proxy and the CA of its environment", async () => {
    const probes = fakeProbes({
      env: {
        KUBECONFIG: "/k",
        HTTPS_PROXY: "http://p.example:3128",
        SSL_CERT_FILE: "/ca.pem",
      },
      files: { "/k": config(), "/ca.pem": "x" },
    });
    await gatherWhere({ probes, hosts: { skipped: "t" } });
    expect(probes.routes).toContainEqual({
      proxy: "http://p.example:3128",
      caFile: "/ca.pem",
    });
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
    expect(r.egress).toEqual({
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
    expect(JSON.stringify(r)).not.toContain(PROXY_SECRET);
    expect(renderWhere(r)).not.toContain(PROXY_SECRET);
  });

  it("reports a CA file that is not there, and an environment the engine refuses, by name and never by value", async () => {
    const missing = await gather({ env: { SSL_CERT_FILE: "/gone.pem" } });
    expect(missing.egress).toMatchObject({ ca: { status: "missing" } });
    expect(missing.recommendation.notes.join("\n")).toContain(
      "/gone.pem does not exist",
    );
    const bad = await gather(
      { env: { HTTPS_PROXY: "not a url secret-in-here" } },
      withHosts,
    );
    expect(bad.egress.status).toBe("invalid");
    expect(bad.hosts).toMatchObject({ status: "skipped" });
    expect(JSON.stringify(bad)).not.toContain("secret-in-here");
  });

  it("asks each name of the list once, through the route, and no wildcard line", async () => {
    const probes = fakeProbes({
      env: { HTTPS_PROXY: "http://127.0.0.1:3128", NO_PROXY: "10.0.0.0/8" },
    });
    const r = await gatherWhere({ probes, hosts: withHosts });
    expect(probes.reached.sort()).toEqual([
      "cdn.playwright.dev",
      "registry-1.docker.io",
    ]);
    expect(probes.routes[0]).toEqual({
      proxy: "http://127.0.0.1:3128",
      noProxy: "10.0.0.0/8",
    });
    expect(r.hosts).toMatchObject({ status: "probed", asked: 2, answering: 2 });
    expect(
      r.hosts.status === "probed" &&
        r.hosts.results.find((h) => h.host === "*.github.com")!.answer,
    ).toMatchObject({ state: "unprobed" });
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
    expect(r.hosts).toMatchObject({ answering: 1, asked: 6 });
    const text = renderWhere(r);
    for (const line of [
      "a.example: the proxy refused it (HTTP 403)",
      "b.example: the name does not resolve",
      "c.example: unreachable (ECONNRESET)",
      "d.example: no answer in 6 s",
      "e.example: its certificate is not trusted (SELF_SIGNED_CERT_IN_CHAIN)",
    ])
      expect(text).toContain(line);
    expect(r.recommendation.notes.join("\n")).toContain(
      "5 of 6 hosts of `local` do not answer",
    );
  });
});

describe("the home folder and a browser", () => {
  it.each([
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
  ])("%j reads as %j", (env, expected) => {
    expect(homeOf(env)).toMatchObject(expected);
  });

  it.each([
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
  ])("%s: a browser is %s", async (_name, w, status) => {
    expect((await gather(w as FakeWorld)).browser.status).toBe(status);
  });

  it("asks the Docker host to keep its state ephemeral only where the home folder goes", async () => {
    const world: FakeWorld = { script: DOCKER_RUNS };
    expect((await placeOf(world)).next[0]).not.toContain("--state ephemeral");
    expect(
      (
        await placeOf({
          ...world,
          env: { GITHUB_ACTIONS: "true", RUNNER_ENVIRONMENT: "github-hosted" },
        })
      ).next[0],
    ).toContain("--state ephemeral");
  });
});

describe("a cloud sandbox", () => {
  const RECORD = "/var/lib/hq-sandbox/last.json";
  const files = { "/etc/os-release": UBUNTU };

  it.each([
    ["the platform's marker", { env: { CLAUDE_CODE_REMOTE: "true" } }, {}],
    ["the setup script's record", {}, { [RECORD]: "{}" }],
    [
      "the record in the folder HQ_SANDBOX_STATE names",
      { env: { HQ_SANDBOX_STATE: "/state" } },
      { "/state/last.json": "{}" },
    ],
  ] as [string, FakeWorld, Record<string, string>][])(
    "is told by %s, and gets one answer whether or not a daemon is up",
    async (_name, world, more) => {
      const w = { ...world, files: { ...files, ...more } };
      const before = await gather({ ...w, script: {} });
      const after = await gather({ ...w, script: DOCKER_RUNS });
      expect(before.sandbox.is).toBe("yes");
      for (const r of [before, after])
        expect(r.recommendation.place).toBe("in-place");
      expect(after.recommendation.why).toBe(before.recommendation.why);
      expect(after.recommendation.next).toEqual(before.recommendation.next);
    },
  );

  it("sends a session where the script has run to the script, not to a new render", async () => {
    const next = (await placeOf({ files: { ...files, [RECORD]: "{}" } })).next;
    expect(next.join("\n")).toContain("--in <repository> <command>");
    expect(next.join("\n")).not.toContain("--out");
  });

  it("is not a CI runner or a machine with neither, where Docker stays first", async () => {
    const places: Record<string, string>[] = [
      {},
      { CI: "true" },
      { GITHUB_ACTIONS: "true" },
    ];
    for (const env of places) {
      const r = await gather({ env, files, script: DOCKER_RUNS });
      expect(r.sandbox).toEqual({ is: "no" });
      expect(r.recommendation.place).toBe("docker");
    }
  });

  it("falls to Docker where the sandbox has no apt", async () => {
    const r = await gather({
      env: { CLAUDE_CODE_REMOTE: "true" },
      script: DOCKER_RUNS,
    });
    expect(r.recommendation.place).toBe("docker");
  });
});

describe("the machine", () => {
  it("names the processor the images are built for, and none for a processor they are not", async () => {
    expect((await gather({ arch: "x64" })).machine.imageArch).toBe("amd64");
    expect((await gather({ arch: "arm64" })).machine.imageArch).toBe("arm64");
    expect((await gather({ arch: "riscv64" })).machine.imageArch).toBeNull();
  });

  it("reads the distribution only on Linux", async () => {
    expect(
      (
        await gather({
          files: { "/etc/os-release": UBUNTU },
          platform: "darwin",
        })
      ).machine.distribution,
    ).toBeNull();
    expect(
      (await gather({ files: { "/etc/os-release": UBUNTU } })).machine
        .distribution,
    ).toEqual({ id: "ubuntu", version: "24.04", debianLike: true });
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
      expect(["docker", "podman"]).toContain(engine);
      if (verb === "run") {
        expect(rest).toEqual(
          expect.arrayContaining(["--rm", "--pull=never", "--network", "none"]),
        );
      } else expect(["info", "compose", "image"].includes(verb!)).toBe(true);
    }
    expect(GONE.code).toBe(127);
  });
});

describe("the commands a recommendation prints", () => {
  const PLACEHOLDER = {
    "<ip>": "203.0.113.7",
    "<contact>": "ops@example.com",
    "<zone>": "dev.example.com",
    "<id>": "srv",
  };

  it.each([
    [
      "docker",
      { script: { ...DOCKER_RUNS }, files: { "/etc/os-release": UBUNTU } },
    ],
    ["none", { platform: "darwin", arch: "arm64" }],
    ["in-place", { script: {}, files: { "/etc/os-release": UBUNTU } }],
  ] as [string, FakeWorld][])(
    "every `hq init host` line of the %s case parses against the verb and writes a host spec",
    async (place, world) => {
      const r = await gather(world);
      expect(r.recommendation.place).toBe(place);
      const lines = r.recommendation.next
        .flatMap((l) => [...l.matchAll(/`hq init host ([^`]*)`/g)])
        .map((m) => m[1]!);
      if (place === "none") expect(lines).not.toHaveLength(0);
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
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), "where-next-"));
        try {
          const done = initHost({
            ...(values as unknown as InitHostOptions),
            dir,
          });
          expect(done.errors).toEqual([]);
          expect(done.ok).toBe(true);
        } finally {
          fs.rmSync(dir, { recursive: true, force: true });
        }
      }
    },
  );
});
