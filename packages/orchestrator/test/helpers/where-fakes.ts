import type { ExecResult } from "../../src/readiness.js";
import type {
  ApiAnswer,
  HostAnswer,
  Route,
  WhereProbes,
} from "../../src/where.js";

/** A program's answer, as a test writes it: `ok("text")`, `fail(1, "stderr")`, or `GONE` (not installed). */
export const ok = (out: string): ExecResult => ({ code: 0, out, err: "" });
export const fail = (code: number, err: string): ExecResult => ({
  code,
  out: "",
  err,
});
export const GONE: ExecResult = { code: 127, out: "", err: "not found" };
export const SLOW: ExecResult = { code: 1, out: "", err: "", timedOut: true };

/** What `docker info --format '{{json .}}'` prints, with the fields the probe reads. */
export const dockerInfo = (o: {
  version?: string;
  cgroup?: "1" | "2";
  rootless?: boolean;
}): string =>
  JSON.stringify({
    ServerVersion: o.version ?? "29.10.0",
    CgroupVersion: o.cgroup ?? "2",
    SecurityOptions: [
      "name=seccomp,profile=builtin",
      ...(o.rootless ? ["name=rootless"] : []),
    ],
  });

/** What `podman info --format json` prints, with the fields the probe reads. */
export const podmanInfo = (o: {
  version?: string;
  cgroup?: "v1" | "v2";
  rootless?: boolean;
}): string =>
  JSON.stringify({
    host: {
      cgroupVersion: o.cgroup ?? "v2",
      security: { rootless: o.rootless ?? false },
    },
    version: { Version: o.version ?? "4.9.3" },
  });

export interface Script {
  /** `docker info`, `docker compose version`, …: the argv joined by spaces, to the answer. */
  [command: string]: ExecResult;
}

/** The wire of `docker run`: any `<engine> run …` is answered by the entry named `run`. */
export interface FakeWorld {
  script?: Script;
  env?: Record<string, string>;
  platform?: NodeJS.Platform;
  arch?: string;
  files?: Record<string, string>;
  /** A host's answer; the default is `answers` directly. */
  hosts?: Record<string, HostAnswer>;
  api?: Record<string, ApiAnswer>;
}

export interface Fake extends WhereProbes {
  calls: string[];
  reached: string[];
  routes: Route[];
}

export function fakeProbes(w: FakeWorld = {}): Fake {
  const calls: string[] = [];
  const reached: string[] = [];
  const routes: Route[] = [];
  const script = w.script ?? {};
  return {
    calls,
    reached,
    routes,
    env: { ...w.env },
    platform: w.platform ?? "linux",
    arch: w.arch ?? "x64",
    exec: async (cmd, args) => {
      const key = `${cmd} ${args.join(" ")}`;
      calls.push(key);
      const run = args[0] === "run" ? script[`${cmd} run`] : undefined;
      return run ?? script[key] ?? GONE;
    },
    readText: (file) => w.files?.[file],
    reach: async (host, route) => {
      reached.push(host);
      routes.push(route);
      return (
        w.hosts?.[host] ?? {
          state: "answers",
          via: route.proxy ? "proxy" : "direct",
        }
      );
    },
    reachApi: async (server, route) => {
      routes.push(route);
      return (
        w.api?.[server] ?? { state: "unreachable", reason: "ECONNREFUSED" }
      );
    },
  };
}

/** Ubuntu 24.04, as `/etc/os-release` writes it. */
export const UBUNTU = [
  'PRETTY_NAME="Ubuntu 24.04.5 LTS"',
  'NAME="Ubuntu"',
  'VERSION_ID="24.04"',
  "ID=ubuntu",
  "ID_LIKE=debian",
].join("\n");

/** A Docker that answers, with compose and one small image to start. */
export const DOCKER_RUNS: Script = {
  "docker info --format {{json .}}": ok(dockerInfo({ cgroup: "2" })),
  "docker compose version --short": ok("2.40.3\n"),
  "docker image ls --format {{.Repository}}:{{.Tag}}\t{{.Size}}": ok(
    "debian:bookworm-slim\t116MB\nbusybox:1.37\t4.4MB\n<none>:<none>\t2MB\n",
  ),
  "docker run": ok(""),
};
