#!/usr/bin/env node
// The gateway under load: N simulated people sign in with GitHub, post on a board, read it and wait on its
// event feed, against the REAL gateway (workerd running dist/gateway.js, started the way the test suites
// start it) on one node or on two nodes that share a bucket. Run by hand, never by CI:
//
//   node apps/gateway/test/load.ts --people 50 --nodes 1
//   node apps/gateway/test/load.ts --people 50,200,1000 --nodes 1,2 --json load.json
//
// What it is NOT: GitHub is the test suites' fake GitHub (answers at once, over loopback), the bucket of a
// two-node run is the test suites' in-memory S3, and the load generator, the fake GitHub, the fake bucket and
// every gateway node share this one machine. The numbers say how the gateway behaves on THIS machine; they are
// not a promise for another one. Every step is a burst: all N people start it at the same moment.
//
// Each person is one GitHub login. A person signs in (POST /auth/token), then reads who they are, posts on
// the board they belong to, reads its messages, and waits on its event feed while one person posts.
// Latency is measured from the moment the request is sent to the moment its whole body is read.
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statfsSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { monitorEventLoopDelay, performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import {
  isMainThread,
  parentPort,
  Worker,
  workerData,
} from "node:worker_threads";
import type { ChildProcess } from "node:child_process";
import type { Json } from "@clankerlabs/common/testing";
import type { TestServer } from "./helpers.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const test = (p: string) => path.join(here, p);

function startThread(role: string, data = {}) {
  const worker = new Worker(fileURLToPath(import.meta.url), {
    workerData: { role, ...data },
  });
  return new Promise<{
    url: string;
    secret: string;
    stop: () => Promise<unknown>;
  }>((resolve, reject) => {
    const stop = () =>
      new Promise((r) => {
        worker.once("exit", r);
        worker.postMessage("stop");
        setTimeout(() => worker.terminate(), 3000).unref();
      });
    worker.once("message", ({ url, secret }) => resolve({ url, secret, stop }));
    worker.once("error", reject);
  });
}

// ---- arguments ---------------------------------------------------------------------------------------------

const USAGE = `usage: node apps/gateway/test/load.ts [options]
  --people 50,200,1000   how many people act, one run each (default 50)
  --nodes 1,2            gateway nodes, one run each; two nodes share a bucket (default 1)
  --layout same,split    which node leads which objects in a two-node run (default same). The sign-in object
                         (Auth) is led by the node whose request touches it first, the boards by the node that
                         started first: "same" signs in through node a first, so node a leads every object;
                         "split" signs in through node b first, so node b leads Auth and node a the boards
  --rounds 3             how many bursts of every step (default 3)
  --boards N             boards the people are spread over (default: one for every 25 people)
  --rate-scale 1000      GATEWAY_OPEN_RATE_SCALE: the limit per address on the sign-in endpoints is the
                         default times this (default 1000: every person here has the address 127.0.0.1)
  --concurrency N        at most N requests in flight at once (default: every person at once)
  --json FILE            also write every number to FILE
  --tmp DIR              where the data directories go (default: the system's temp directory); each is
                         deleted when its run ends`;

function parseArgs(argv: string[]) {
  const opts = {
    people: [50],
    nodes: [1],
    layout: ["same"],
    rounds: 3,
    boards: 0,
    rateScale: 1000,
    concurrency: 0,
    json: "",
    tmp: os.tmpdir(),
  };
  const ints = (v: unknown, flag: unknown) => {
    const list = String(v)
      .split(",")
      .map((x) => Number(x.trim()));
    if (!list.length || list.some((n) => !Number.isInteger(n) || n < 1))
      fail(`${flag} takes whole numbers of 1 or more, comma separated`);
    return list;
  };
  for (let i = 0; i < argv.length; i++) {
    const [flag, inline] = argv[i]!.split(/=(.*)/s);
    const value = () => (inline !== undefined ? inline : argv[++i]);
    if (flag === "--help" || flag === "-h") {
      console.log(USAGE);
      process.exit(0);
    } else if (flag === "--people") opts.people = ints(value(), flag);
    else if (flag === "--nodes") {
      opts.nodes = ints(value(), flag);
      if (opts.nodes.some((n) => n > 2)) fail("--nodes is 1 or 2");
    } else if (flag === "--layout") {
      opts.layout = String(value())
        .split(",")
        .map((x) => x.trim());
      if (opts.layout.some((x) => x !== "same" && x !== "split"))
        fail("--layout is same, split or same,split");
    } else if (flag === "--rounds") opts.rounds = ints(value(), flag)[0]!;
    else if (flag === "--boards") opts.boards = ints(value(), flag)[0]!;
    else if (flag === "--rate-scale") opts.rateScale = ints(value(), flag)[0]!;
    else if (flag === "--concurrency")
      opts.concurrency = ints(value(), flag)[0]!;
    else if (flag === "--json") opts.json = value() ?? "";
    else if (flag === "--tmp") opts.tmp = path.resolve(value()!);
    else fail(`unknown option ${flag}\n${USAGE}`);
  }
  return opts;
}
function fail(message: string) {
  console.error(message);
  process.exit(2);
}

// ---- the machine and the processes -------------------------------------------------------------------------

const readText = (file: string) => {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return "";
  }
};
const TICKS = 100; // clock ticks per second in /proc/<pid>/stat on Linux

/**
 * Resident memory in MB, CPU seconds and the CPU seconds of each thread, of a process (and its children), from /proc.
 * A thread that is at one second of CPU for every second of the clock is a core that is full.
 */
function processUse(pid = 0) {
  const pids = [
    pid,
    ...readText(`/proc/${pid}/task/${pid}/children`)
      .split(/\s+/)
      .filter(Boolean)
      .map(Number),
  ];
  const ticksOf = (file: string) => {
    const stat = readText(file);
    const rest = stat.slice(stat.lastIndexOf(")") + 2).split(" "); // from the state field on
    return Number(rest[11] ?? 0) + Number(rest[12] ?? 0); // utime + stime
  };
  let kb = 0;
  let ticks = 0;
  const threads: Record<string, number> = {};
  for (const p of pids) {
    kb += Number(
      /VmRSS:\s+(\d+)/.exec(readText(`/proc/${p}/status`))?.[1] ?? 0,
    );
    ticks += ticksOf(`/proc/${p}/stat`);
    for (const t of listThreads(p))
      threads[`${p}:${t}`] = ticksOf(`/proc/${p}/task/${t}/stat`) / TICKS;
  }
  return { mb: kb / 1024, cpu: ticks / TICKS, threads };
}
const listThreads = (p: number | string) => {
  try {
    return readdirSync(`/proc/${p}/task`);
  } catch {
    return [];
  }
};
/** The busiest thread's CPU seconds between two readings. */
type Use = ReturnType<typeof processUse>;
const busiest = (before: Use | undefined, after: Use | undefined) =>
  Math.max(
    0,
    ...Object.keys(after!.threads).map(
      (t) => after!.threads[t]! - (before!.threads[t] ?? 0),
    ),
  );

function machine(tmp: string) {
  const cpus = os.cpus();
  let disk = "";
  try {
    const s = statfsSync(tmp);
    disk = `${((s.bavail * s.bsize) / 1024 ** 3).toFixed(1)} GiB free`;
  } catch {
    /* not shown */
  }
  const quota = readText("/sys/fs/cgroup/cpu.max").trim();
  return {
    cores: os.availableParallelism(),
    cpu: cpus[0]?.model ?? "unknown",
    memoryGiB: Number((os.totalmem() / 1024 ** 3).toFixed(1)),
    cgroupCpu: quota || "no limit set",
    kernel: `${os.type()} ${os.release()}`,
    node: process.version,
    loadAtStart: os.loadavg().map((x) => Number(x.toFixed(2))),
    disk,
    tmp,
  };
}

// ---- numbers -----------------------------------------------------------------------------------------------

const pct = (sorted: number[], p: number): number | null =>
  sorted.length
    ? sorted[
        Math.min(
          sorted.length - 1,
          Math.max(0, Math.ceil((p / 100) * sorted.length) - 1),
        )
      ]!
    : null;
const ms = (x: number | null | undefined) =>
  x === null || x === undefined ? "-" : x >= 100 ? x.toFixed(0) : x.toFixed(1);

/** One request: how long it took, and what went wrong when it was not the answer its step expects. */
interface Sample {
  ok: boolean;
  ms: number;
  node: string;
  what?: string;
  data?: Json;
}

function summarize(samples: Sample[], seconds: number) {
  const ok = samples
    .filter((s) => s.ok)
    .map((s) => s.ms)
    .sort((a: number, b: number) => a - b);
  const errors: Record<string, number> = {};
  for (const s of samples)
    if (!s.ok) errors[s.what ?? ""] = (errors[s.what ?? ""] ?? 0) + 1;
  return {
    count: samples.length,
    errors: samples.length - ok.length,
    errorKinds: errors,
    p50: pct(ok, 50),
    p95: pct(ok, 95),
    p99: pct(ok, 99),
    max: ok.at(-1) ?? null,
    perSecond: seconds > 0 ? samples.length / seconds : 0,
  };
}

// ---- one run -----------------------------------------------------------------------------------------------

const KEY = "0123456789abcdef".repeat(4);
const ORG = "acme";
const POST_TEXT =
  "a message from the load script, about the length of a short status line";

// What a run holds, so that a run ended by a signal or an error leaves no gateway process and no data directory behind.
const live = {
  children: new Set<ChildProcess>(),
  dirs: new Set<string>(),
};
process.on("exit", () => {
  for (const c of live.children) c.kill("SIGKILL");
  for (const d of live.dirs) rmSync(d, { recursive: true, force: true });
});
for (const signal of ["SIGINT", "SIGTERM"])
  process.on(signal, () => process.exit(130));

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const info = machine(opts.tmp);
  console.log("MACHINE");
  console.log(
    `  ${info.cores} cores (${info.cpu}), ${info.memoryGiB} GiB memory, ${info.kernel}, node ${info.node}`,
  );
  console.log(
    `  cgroup cpu limit: ${info.cgroupCpu}; load average at start ${info.loadAtStart.join(" ")}; ${info.disk} in ${info.tmp}`,
  );
  console.log(
    "  The load generator, the fake GitHub, the fake bucket and every gateway node run on this one machine.\n",
  );
  const runs = [];
  for (const nodes of opts.nodes) {
    for (const layout of nodes > 1 ? opts.layout : ["same"]) {
      for (const people of opts.people)
        runs.push(await run({ people, nodes, layout, opts }));
    }
  }
  if (opts.json)
    writeFileSync(
      opts.json,
      JSON.stringify(
        { machine: info, date: new Date().toISOString().slice(0, 10), runs },
        null,
        2,
      ) + "\n",
    );
}

async function run({
  people,
  nodes: nodeCount,
  layout,
  opts,
}: {
  people: number;
  nodes: number;
  layout: string;
  opts: {
    people: number[];
    nodes: number[];
    layout: string[];
    rounds: number;
    boards: number;
    rateScale: number;
    concurrency: number;
    json: string;
    tmp: string;
  };
}) {
  const { testServer, freePort, sleep } = await import(test("helpers.ts"));
  const boardCount = Math.min(
    people,
    opts.boards || Math.max(1, Math.ceil(people / 25)),
  );
  const names = Array.from({ length: people }, (_, i) => `person${i}`);
  const users = Object.fromEntries(
    names.map((login, i) => [`ghp_load_${i}`, { login, id: 100000 + i }]),
  );
  const tStart = performance.now();
  const dirs = [];
  const gh = await startThread("github", { users, orgs: { [ORG]: names } });
  const store = nodeCount > 1 ? await startThread("store") : null;
  const nodes: {
    pid: number;
    name: string;
    address: string;
    srv: TestServer;
    url: string;
  }[] = [];
  const phases = [];
  const loop = monitorEventLoopDelay({ resolution: 5 });
  loop.enable();
  try {
    const github = {
      GATEWAY_GITHUB_API: gh.url,
      GATEWAY_GITHUB_URL: gh.url,
      GATEWAY_GITHUB_ORG: ORG,
      GATEWAY_GITHUB_CLIENT_ID: "Iv1.load",
      ...(store ? { GATEWAY_PUBLIC_ORIGIN: "https://gateway.load.test" } : {}),
    };
    for (let n = 0; n < nodeCount; n++) {
      const dataDir = mkdtempSync(path.join(opts.tmp, "gw-load-"));
      dirs.push(dataDir);
      live.dirs.add(dataDir);
      const cluster = store
        ? {
            GATEWAY_CLUSTER_BUCKET: "s3://hq/load/",
            GATEWAY_CLUSTER_ENDPOINT: store.url,
            GATEWAY_CLUSTER_ADDRESS: `127.0.0.1:${await freePort()}`,
          }
        : null;
      // The fake GitHub's own client secret: a sign-in then also asks GitHub whether the token is this sign-in app's, as a real one does.
      const secrets = {
        GATEWAY_GITHUB_CLIENT_SECRET: gh.secret,
        ...(store
          ? {
              GATEWAY_CLUSTER_KEY: KEY,
              GATEWAY_CLUSTER_ACCESS_KEY_ID: "test",
              GATEWAY_CLUSTER_SECRET_ACCESS_KEY: "test",
            }
          : {}),
      };
      const srv = await testServer({
        github,
        secrets,
        cluster,
        dataDir,
        tunables: { GATEWAY_OPEN_RATE_SCALE: String(opts.rateScale) },
      });
      live.children.add(srv.child);
      nodes.push({
        srv,
        name: String.fromCharCode(97 + n),
        url: srv.url,
        pid: srv.child.pid!,
        address: cluster?.GATEWAY_CLUSTER_ADDRESS ?? "",
      });
    }

    const headers = (token: string) => ({
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    });
    const tokens = new Array(people).fill("");
    const nodeOf = (i: number) => nodes[i % nodes.length]!;
    const boardOf = (i: number) => `load-${i % boardCount}`;

    // One request: its latency, and whether the answer is the one the step expects.
    const request = async (
      node: { url: string; name: string },
      method: string,
      p: string,
      {
        token = "",
        body,
        expect = 200,
        timeoutMs = 60000,
        parse,
      }: {
        token?: string;
        body?: unknown;
        expect?: number;
        timeoutMs?: number;
        parse?: (text: string) => Json;
      } = {},
    ) => {
      const t0 = performance.now();
      try {
        const r = await fetch(node.url + p, {
          method,
          headers: token
            ? headers(token)
            : { "content-type": "application/json" },
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: AbortSignal.timeout(timeoutMs),
        });
        const text = await r.text();
        const took = performance.now() - t0;
        if (r.status !== expect)
          return {
            ok: false,
            ms: took,
            what: `status ${r.status}`,
            node: node.name,
          };
        return {
          ok: true,
          ms: took,
          node: node.name,
          data: parse ? parse(text) : undefined,
        };
      } catch (error) {
        const e = error as Error & { cause?: { code?: string } };
        return {
          ok: false,
          ms: performance.now() - t0,
          what:
            e?.name === "TimeoutError"
              ? "timeout"
              : (e?.cause?.code ?? e?.name ?? "error"),
          node: node.name,
        };
      }
    };

    // The cap on requests in flight (default none: every person at once).
    let inFlight = 0;
    const waiting: ((value: unknown) => void)[] = [];
    const gate = async (fn: () => Promise<Sample>) => {
      if (opts.concurrency) {
        while (inFlight >= opts.concurrency)
          await new Promise((r) => waiting.push(r));
        inFlight++;
      }
      try {
        return await fn();
      } finally {
        if (opts.concurrency) {
          inFlight--;
          waiting.shift()?.(null);
        }
      }
    };

    const sampler = () => {
      const peak = nodes.map(() => 0);
      const read = () =>
        nodes.forEach(
          (n, k) => (peak[k] = Math.max(peak[k]!, processUse(n.pid).mb)),
        );
      read();
      const timer = setInterval(read, 200);
      return () => (clearInterval(timer), read(), peak);
    };

    /**
     * One burst: `groups` is a list of { label, who, send }, all started at the same moment. A person in `who`
     * sends one request; its sample is added to the step named by the group's label (or by `label`).
     */
    interface Burst {
      label: string;
      samples: Sample[];
      seconds: number;
      rss: number[];
      cpu: number[];
      busy: number[];
      generatorCpu: number;
      lag: number;
      rounds: number;
      requests?: number;
      postErrors?: number;
    }
    const bursts = new Map<string, Burst>(); // by label
    async function burst(
      groups: {
        who: number[];
        send: (i: number) => Promise<Sample>;
        label?: string;
      }[],
      { label: stepLabel }: { label?: string } = {},
    ) {
      const before = nodes.map((n) => processUse(n.pid));
      const cpuBefore = process.cpuUsage();
      loop.reset();
      const stop = sampler();
      const t0 = performance.now();
      const results = await Promise.all(
        groups.map(async (g) => ({
          g,
          samples: await Promise.all(g.who.map((i) => gate(() => g.send(i)))),
        })),
      );
      const seconds = (performance.now() - t0) / 1000;
      const peak = stop();
      const after = nodes.map((n) => processUse(n.pid));
      const cpuAfter = process.cpuUsage(cpuBefore);
      const lag = loop.percentile(99) / 1e6;
      for (const { g, samples } of results) {
        const key = g.label ?? stepLabel ?? "";
        const cur: Burst = bursts.get(key) ?? {
          label: key,
          samples: [],
          seconds: 0,
          rss: nodes.map(() => 0),
          cpu: nodes.map(() => 0),
          busy: nodes.map(() => 0),
          generatorCpu: 0,
          lag: 0,
          rounds: 0,
        };
        cur.samples.push(...samples);
        cur.seconds += seconds;
        cur.rounds++;
        peak.forEach((v, k) => (cur.rss[k] = Math.max(cur.rss[k]!, v)));
        before.forEach((b, k) => (cur.cpu[k]! += after[k]!.cpu - b.cpu));
        before.forEach((b, k) => (cur.busy[k]! += busiest(b, after[k])));
        cur.generatorCpu += (cpuAfter.user + cpuAfter.system) / 1e6;
        // The CPU of a burst is shared by every group in it: a request's share is over all of them.
        cur.requests =
          (cur.requests ?? 0) +
          results.reduce((a, x) => a + x.samples.length, 0);
        cur.lag = Math.max(cur.lag, lag);
        bursts.set(key, cur);
      }
    }
    const everyone = [...Array(people).keys()];
    const step = async (
      label: string,
      rounds: number,
      send: (i: number) => Promise<Sample>,
      who = everyone,
    ) => {
      const began = performance.now();
      for (let r = 0; r < rounds; r++) await burst([{ label, who, send }]);
      phases.push({
        phase: label,
        seconds: (performance.now() - began) / 1000,
      });
    };

    // The objects each node leads, as the bucket records them (a two-node run).
    let leaders = null;
    const readLeaders = async () => {
      const list = await (
        await fetch(
          `${store!.url}/hq?list-type=2&prefix=${encodeURIComponent("load/")}`,
        )
      ).text();
      const keys = [...list.matchAll(/<Key>([^<]*leader\.json)<\/Key>/g)].map(
        (m) => m[1],
      );
      const byNode = new Map();
      for (const k of keys) {
        const body = JSON.parse(
          await (await fetch(`${store!.url}/hq/${k}`)).text(),
        );
        byNode.set(body.node, (byNode.get(body.node) ?? 0) + 1);
      }
      const addrs = new Map();
      for (const k of (
        await (
          await fetch(
            `${store!.url}/hq?list-type=2&prefix=${encodeURIComponent("load/")}`,
          )
        ).text()
      ).matchAll(/<Key>([^<]*\/nodes\/[^<]*\.json)<\/Key>/g)) {
        const body = JSON.parse(
          await (await fetch(`${store!.url}/hq/${k[1]}`)).text(),
        );
        addrs.set(body.node, body.address);
      }
      return { keys, byNode, addrs };
    };
    // The Auth object is led by the node whose request touches it first. The board registry and every board
    // are led by the node that started first (a node keeps the objects it was handed at start, and a board is
    // made from the registry). So the first sign-in picks the layout: through node a, node a leads everything
    // ("same"); through node b, node b leads Auth and node a the boards ("split").
    const authNode = nodes[layout === "split" ? 1 : 0]!;
    const authOwner = authNode.name;
    {
      const t0 = performance.now();
      const w = await request(authNode, "POST", "/auth/token", {
        body: { github_token: "ghp_load_0" },
        expect: 201,
      });
      if (!w.ok)
        throw new Error(
          `the warm-up sign-in failed: ${w.what}; the gateway log: ${authNode.srv.log.slice(-500)}`,
        );
      for (const n of nodes)
        if (n !== authNode)
          await request(n, "POST", "/auth/token", {
            body: { github_token: "ghp_load_0" },
            expect: 201,
          });
      if (store) {
        const first = await readLeaders();
        const led = Object.fromEntries(
          nodes.map((n) => [
            n.name,
            [...first.byNode]
              .filter(([id]) => first.addrs.get(id) === n.address)
              .reduce((a, [, c]) => a + c, 0),
          ]),
        );
        const expected =
          layout === "split"
            ? led.b === 1 && led.a! >= 1
            : led.b === 0 && led.a! >= 1;
        if (!expected)
          throw new Error(
            `layout "${layout}" did not come out as meant: objects led after the first sign-in ${JSON.stringify(led)}`,
          );
      }
      phases.push({
        phase: "warm-up",
        seconds: (performance.now() - t0) / 1000,
      });
    }
    const startUse = nodes.map((n) => processUse(n.pid));
    const leadersAtStart = store ? await readLeaders() : null;

    // -- steps
    await step("healthz (no sign-in, no object)", opts.rounds, (i: number) =>
      request(nodeOf(i), "GET", "/healthz"),
    );
    await step("sign-in (POST /auth/token)", opts.rounds, async (i: number) => {
      const r = await request(nodeOf(i), "POST", "/auth/token", {
        body: { github_token: `ghp_load_${i}` },
        expect: 201,
        parse: (t: string) => JSON.parse(t).token,
      });
      if (r.ok) tokens[i] = r.data;
      return r;
    });
    await step("whoami (GET /auth/whoami)", opts.rounds, (i: number) =>
      request(nodeOf(i), "GET", "/auth/whoami", { token: tokens[i] }),
    );
    // Boards: person b makes board load-b. Every board is made through the node of its maker.
    await step(
      "board create (POST /b)",
      1,
      (i: number) =>
        request(nodeOf(i), "POST", "/b", {
          token: tokens[i],
          body: { name: boardOf(i) },
          expect: 201,
        }),
      [...Array(boardCount).keys()],
    );
    await step("board post (POST /b/x/messages)", opts.rounds, (i: number) =>
      request(nodeOf(i), "POST", `/b/${boardOf(i)}/messages`, {
        token: tokens[i],
        body: { channel: "general", text: `${POST_TEXT} ${i}` },
        expect: 201,
      }),
    );
    await step("board read (GET /b/x/messages)", opts.rounds, (i: number) =>
      request(nodeOf(i), "GET", `/b/${boardOf(i)}/messages?channel=general`, {
        token: tokens[i],
      }),
    );

    // Sign-ins next to reads: half the people sign in while the other half read, at the same moment. If the
    // Auth object is what holds a read up, the reads are slower here than in the step above.
    {
      const began = performance.now();
      const half = Math.floor(people / 2);
      for (let r = 0; r < opts.rounds; r++) {
        await burst([
          {
            label: "mixed: sign-in (with reads at once)",
            who: everyone.slice(0, half),
            send: (i: number) =>
              request(nodeOf(i), "POST", "/auth/token", {
                body: { github_token: `ghp_load_${i}` },
                expect: 201,
              }),
          },
          {
            label: "mixed: board read (with sign-ins at once)",
            who: everyone.slice(half),
            send: (i: number) =>
              request(
                nodeOf(i),
                "GET",
                `/b/${boardOf(i)}/messages?channel=general`,
                { token: tokens[i] },
              ),
          },
        ]);
      }
      phases.push({
        phase: "mixed",
        seconds: (performance.now() - began) / 1000,
      });
    }

    // The event feed: every person waits on their board's feed, then one person on each board posts. A
    // waiter's latency is from that post to the answer it wakes with.
    {
      const began = performance.now();
      let postedAt = 0;
      const waitersFor = (i: number) =>
        (async () => {
          const r = await request(
            nodeOf(i),
            "GET",
            `/b/${boardOf(i)}/events?wait=30`,
            {
              token: tokens[i],
              timeoutMs: 45000,
              parse: (t: string) => JSON.parse(t).events?.length ?? 0,
            },
          );
          const done = performance.now();
          if (!r.ok) return r;
          if (!postedAt || done < postedAt)
            return {
              ok: false,
              ms: r.ms,
              what: "answered before the post",
              node: r.node,
            };
          if (r.data < 1)
            return {
              ok: false,
              ms: r.ms,
              what: "woke with no event",
              node: r.node,
            };
          return { ...r, ms: done - postedAt };
        })();
      const stop = sampler();
      const pollers = everyone.map((i) => waitersFor(i));
      await sleep(Math.min(8000, 1500 + people * 4)); // every long poll is open on its board
      const posters = [...Array(boardCount).keys()];
      // The CPU and the clock of this step are counted from the post: before it the nodes only hold the polls open.
      const before = nodes.map((n) => processUse(n.pid));
      const cpuBefore = process.cpuUsage();
      loop.reset();
      postedAt = performance.now();
      const posts = await Promise.all(
        posters.map((i) =>
          request(nodeOf(i), "POST", `/b/${boardOf(i)}/messages`, {
            token: tokens[i],
            body: { channel: "general", text: "wake up" },
            expect: 201,
          }),
        ),
      );
      const woke = await Promise.all(pollers);
      const peak = stop();
      const after = nodes.map((n) => processUse(n.pid));
      const cpuAfter = process.cpuUsage(cpuBefore);
      bursts.set("event feed: wake-up after a post", {
        label: "event feed: wake-up after a post",
        samples: woke,
        seconds: Math.max(0.001, Math.max(...woke.map((s) => s.ms)) / 1000),
        rss: peak,
        cpu: after.map((a, k) => a.cpu - before[k]!.cpu),
        busy: after.map((a, k) => busiest(before[k], a)),
        generatorCpu: (cpuAfter.user + cpuAfter.system) / 1e6,
        lag: loop.percentile(99) / 1e6,
        requests: woke.length,
        rounds: 1,
        postErrors: posts.filter((p) => !p.ok).length,
      });
      phases.push({
        phase: "event feed",
        seconds: (performance.now() - began) / 1000,
      });
    }

    if (store) leaders = await readLeaders();
    const final = nodes.map((n) => processUse(n.pid));
    const steps = [...bursts.values()].map((b) => {
      const byNode =
        nodes.length > 1
          ? Object.fromEntries(
              nodes.map((n) => [
                n.name,
                summarize(
                  b.samples.filter((s: { node: unknown }) => s.node === n.name),
                  b.seconds,
                ),
              ]),
            )
          : null;
      return {
        label: b.label,
        rounds: b.rounds,
        seconds: b.seconds,
        ...summarize(b.samples, b.seconds),
        nodeRssMaxMB: b.rss.map((x: number) => Number(x.toFixed(0))),
        nodeCpuSeconds: b.cpu.map((x: number) => Number(x.toFixed(2))),
        cpuMsPerRequest: Number(
          (
            (1000 * b.cpu.reduce((a, x) => a + x, 0)) /
            Math.max(1, b.requests ?? b.samples.length)
          ).toFixed(2),
        ),
        nodeBusiestThreadPct: b.busy.map((x: number) =>
          Math.round((100 * x) / Math.max(b.seconds, 0.001)),
        ),
        generatorCpuSeconds: Number(b.generatorCpu.toFixed(1)),
        generatorLoopLagP99Ms: Number(b.lag.toFixed(1)),
        byNode,
        postErrors: b.postErrors,
      };
    });
    const result = {
      people,
      nodes: nodeCount,
      boards: boardCount,
      rounds: opts.rounds,
      rateScale: opts.rateScale,
      concurrency: opts.concurrency || "every person at once",
      layout: nodeCount > 1 ? layout : null,
      authOwner: nodeCount > 1 ? authOwner : null,
      leadersAtStart: leadersAtStart
        ? Object.fromEntries(
            [...leadersAtStart.byNode].map(([node, n]) => [
              leadersAtStart.addrs.get(node) ?? node,
              n,
            ]),
          )
        : null,
      leaders: leaders
        ? Object.fromEntries(
            [...leaders.byNode].map(([node, n]) => [
              leaders.addrs.get(node) ?? node,
              n,
            ]),
          )
        : null,
      nodeAddresses: nodes.map((n) => ({ node: n.name, address: n.address })),
      nodeRssStartMB: startUse.map((f) => Number(f.mb.toFixed(0))),
      nodeRssEndMB: final.map((f) => Number(f.mb.toFixed(0))),
      setupSeconds: Number(
        (
          (performance.now() - tStart) / 1000 -
          phases.reduce((a, p) => a + p.seconds, 0)
        ).toFixed(1),
      ),
      phases: phases.map((p) => ({
        phase: p.phase,
        seconds: Number(p.seconds.toFixed(1)),
      })),
      steps,
      totalSeconds: Number(((performance.now() - tStart) / 1000).toFixed(1)),
      nodeErrors: nodes.map((n) =>
        /\b(error|exception|panic)\b/i.test(
          n.srv.log.replace(/warning: GATEWAY_GITHUB_CLIENT_SECRET[^\n]*/g, ""),
        )
          ? n.srv.log.slice(-400)
          : "",
      ),
    };
    report(result, nodes);
    return result;
  } finally {
    for (const n of nodes) await n.srv.stop().catch(() => {});
    await store?.stop().catch(() => {});
    await gh.stop().catch(() => {});
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
  }
}

// ---- the report --------------------------------------------------------------------------------------------

function report(r: Json, nodes: { name: string }[]) {
  const line = "-".repeat(118);
  console.log(line);
  console.log(
    `${r.people} PEOPLE, ${r.nodes} NODE${r.nodes > 1 ? "S" : ""}${r.layout ? ` (layout ${r.layout})` : ""}: ${r.boards} boards, ${r.rounds} bursts of each step, requests in flight: ${r.concurrency}, sign-in limit scale ${r.rateScale}`,
  );
  console.log(
    `  phases (seconds each lasted): ${r.phases.map((p: { phase: string; seconds: unknown }) => `${p.phase.replace(/ \(.*$/, "")} ${p.seconds}`).join(", ")}`,
  );
  console.log(
    `  start-up of the fakes and the node(s) ${r.setupSeconds}s; whole run ${r.totalSeconds}s; node memory after start-up (MB): ${r.nodeRssStartMB.join(" / ")}`,
  );
  if (r.nodes > 1) {
    const named = (o: object) =>
      Object.entries(o)
        .map(
          ([addr, n]) =>
            `node ${r.nodeAddresses.find((x: { address: unknown }) => x.address === addr)?.node ?? addr}: ${n}`,
        )
        .join(", ");
    console.log(
      `  layout "${r.layout}": the Auth object is led by node ${r.authOwner}; objects led after the warm-up (${named(r.leadersAtStart)}), at the end (${named(r.leaders)})`,
    );
  }
  const header = [
    "step",
    "count",
    "errors",
    "p50 ms",
    "p95 ms",
    "p99 ms",
    "max ms",
    "req/s",
    "node MB (peak)",
    "node cpu s",
    "cpu ms/req",
    "busiest thread %",
    "gen cpu s",
    "gen lag ms",
  ];
  const rows = [header];
  for (const s of r.steps) {
    rows.push([
      s.label,
      s.count,
      s.errors,
      ms(s.p50),
      ms(s.p95),
      ms(s.p99),
      ms(s.max),
      s.perSecond.toFixed(0),
      s.nodeRssMaxMB.join(" / "),
      s.nodeCpuSeconds.join(" / "),
      s.cpuMsPerRequest.toFixed(2),
      s.nodeBusiestThreadPct.join(" / "),
      s.generatorCpuSeconds,
      s.generatorLoopLagP99Ms,
    ]);
    if (s.byNode) {
      for (const n of nodes) {
        const b = s.byNode[n.name];
        rows.push([
          `    via node ${n.name}${n.name === r.authOwner ? " (leads Auth)" : " (does not lead Auth)"}`,
          b.count,
          b.errors,
          ms(b.p50),
          ms(b.p95),
          ms(b.p99),
          ms(b.max),
          "",
          "",
          "",
          "",
          "",
          "",
          "",
        ]);
      }
    }
    if (s.errors)
      rows.push([
        `    errors: ${JSON.stringify(s.errorKinds)}`,
        "",
        "",
        "",
        "",
        "",
        "",
        "",
        "",
        "",
        "",
        "",
        "",
        "",
      ]);
  }
  const widths = header.map((_, c) =>
    Math.max(...rows.map((row) => String(row[c]).length)),
  );
  for (const [k, row] of rows.entries()) {
    console.log(
      row
        .map((cell, c) =>
          c === 0
            ? String(cell).padEnd(widths[c]!)
            : String(cell).padStart(widths[c]!),
        )
        .join("  "),
    );
    if (k === 0) console.log(widths.map((w) => "-".repeat(w)).join("  "));
  }
  console.log(
    `  node memory at the end of the run (MB): ${r.nodeRssEndMB.join(" / ")}`,
  );
  for (const [k, e] of r.nodeErrors.entries())
    if (e) console.log(`  node ${nodes[k]!.name} log mentions an error:\n${e}`);
  console.log("");
}

// ---- the fakes run on threads of their own, so their work is not the generator's ---------------------------

if (!isMainThread) {
  const { role, ...data } = workerData;
  if (role === "github") {
    const { fakeGithub } = await import(test("helpers.ts"));
    const gh = await fakeGithub({ users: data.users, orgs: data.orgs });
    parentPort!.postMessage({ url: gh.url, secret: gh.webSecret });
    parentPort!.on("message", async () => {
      await gh.close();
      process.exit(0);
    });
  } else if (role === "store") {
    const { startFakeS3 } = await import(test("fake-s3.ts"));
    const store = await startFakeS3();
    parentPort!.postMessage({ url: store.url });
    parentPort!.on("message", async () => {
      await store.stop();
      process.exit(0);
    });
  }
} else {
  await main();
}
