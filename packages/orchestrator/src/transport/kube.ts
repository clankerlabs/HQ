import * as http from "node:http";
import * as https from "node:https";
import { PassThrough, Writable, type Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type * as ClientNode from "@kubernetes/client-node";
import type { WebSocketHandler } from "@kubernetes/client-node/dist/web-socket-handler.js";
import { sharedMasker } from "../providers/secrets/mask.js";
import {
  describeStatus,
  podStatus,
  type KubePodStatus,
} from "../runtime/kubernetes/status.js";
import { MANAGED_BY, podNamespace } from "../runtime/kubernetes/names.js";
import { phase } from "../host/phase.js";
import { proxyFromEnv } from "./env-proxy.js";
import { step } from "../machine/machine.js";
import {
  kubeExecMachine,
  type KubeExecEvent,
  type KubeExecState,
} from "./kube-exec.machine.js";
import { pollMachine } from "./poll.machine.js";
import type { KubeTarget } from "./kubeconfig.js";

/**
 * THE `kube` TRANSPORT: how the engine reaches a host that is a cluster. Everything here is the
 * cluster's own HTTPS API, with the credentials of the kubeconfig (`kubeconfig.ts`): a command in a
 * container (the `pods/exec` subresource, a WebSocket upgrade of the same HTTPS connection), a
 * container's log, an attach, and a read of a pod's readiness. There is no ssh, no `kubectl` binary
 * and no port of the cluster other than its API server, so a sandbox that can only make HTTPS requests
 * (a cloud agent) can drive pods on any cluster it can reach.
 *
 * It is for exec, logs, attach and waits ONLY. What a pod IS on a cluster is declared as the pod's
 * stage (`runtime/kubernetes/stage.ts`) and applied by the infrastructure engine; nothing here creates
 * or changes an object.
 *
 * A kubeconfig user that signs in by running a program (an `exec` plugin, an `auth-provider`) is refused
 * before this file is reached (`kubeTargetOf`), and the client library is told the same policy
 * (`DenyAll`) so no other path of it can start one: a program runs only where the host spec allows it
 * (`transport.kube.allowExecPlugins`).
 *
 * A sandbox that reaches the network only through an HTTPS proxy sets `HTTPS_PROXY` (and `NO_PROXY`):
 * when the kubeconfig's cluster names no `proxy-url` of its own, the proxy of the environment is used
 * for the API calls and the exec sockets alike (`env-proxy.ts`).
 *
 * Input that ends (a string, a pipe) needs the cluster's `v5.channel.k8s.io` exec protocol, the only one with
 * a frame that closes stdin without closing the whole connection (the older `v4` closes both, and a
 * command's answer that was still to come is lost): a call that fails that way says so, and names the
 * version that has it. Input that does not end (a terminal) works on both.
 *
 * The client library is ESM-only and large, so it is loaded the first time a call needs it: `validate`,
 * `plan` and every host that is not a cluster never pay for it.
 */

/** A container of a Pod: the three names every call of this transport addresses. */
export interface PodRef {
  namespace: string;
  pod: string;
  container: string;
}

/** What a command in a container did. `code` is the command's exit code. */
interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** The streams of an interactive call. `tty` gives the command a terminal (stderr is then part of stdout). */
export interface KubeIo {
  stdin: Readable;
  stdout: Writable;
  stderr: Writable;
  tty: boolean;
}

interface LogOptions {
  /** Keep the stream open and write what the container logs next. */
  follow?: boolean;
  /** Only the last this many lines. */
  tail?: number;
  /** The previous instance of the container (after a restart). */
  previous?: boolean;
}

/** A running log read: `done` settles when the stream ended (or was stopped). */
interface LogStream {
  stop(): void;
  done: Promise<void>;
}

interface WaitOptions {
  /** Default five minutes. */
  timeoutMs?: number;
  /** Default two seconds. */
  intervalMs?: number;
}

export interface KubeTransport {
  /** Runs `command` (an argument list: no shell reads it) in the container and answers what it did. */
  exec(
    ref: PodRef,
    command: readonly string[],
    opts?: { stdin?: string; timeoutMs?: number },
  ): Promise<ExecResult>;
  /** Runs `command` with the caller's streams (a login shell, a REPL) and answers its exit code. */
  shell(ref: PodRef, command: readonly string[], io: KubeIo): Promise<number>;
  /** Attaches the caller's streams to the container's main process; settles when the connection closes. */
  attach(ref: PodRef, io: KubeIo): Promise<void>;
  /** Writes the container's log (secrets masked, line by line) to `out`. */
  logs(ref: PodRef, opts: LogOptions, out: Writable): Promise<LogStream>;
  /** The pod's workloads and what each container waits for, from the cluster. */
  status(host: string, project: string): Promise<KubePodStatus>;
  /** Polls `status` until every workload of the pod is ready; throws what is still waiting at the timeout. */
  waitReady(
    host: string,
    project: string,
    opts?: WaitOptions,
  ): Promise<KubePodStatus>;
}

/** The client library: its public surface and the socket handler it does not export, which gets sinks of ours. */
interface KubeClientLib {
  k8s: typeof ClientNode;
  WebSocketHandler: typeof WebSocketHandler;
}

const loadClientLib = async (): Promise<KubeClientLib> => ({
  k8s: await import("@kubernetes/client-node"),
  WebSocketHandler: (
    await import("@kubernetes/client-node/dist/web-socket-handler.js")
  ).WebSocketHandler,
});

/** The seams of the transport: the library's loader (tests may count it), the environment, the clock and the sleep. */
export interface KubeTransportDeps {
  load?: () => Promise<KubeClientLib>;
  /** Where the proxy settings come from; default `process.env`. */
  env?: NodeJS.ProcessEnv;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

/** The minimal shape of the library's WebSocket (`ws`) the transport drives. */
interface Socket {
  /** The exec protocol the server chose (`v5.channel.k8s.io`, `v4.channel.k8s.io`, …). */
  protocol: string;
  on(event: "close", fn: () => void): unknown;
  on(event: "error", fn: (e: Error) => void): unknown;
  close(): void;
}

/** The exec protocol with a frame that closes a command's stdin (Kubernetes 1.30, where the API server offers it by default). */
const CLOSES_STDIN = "v5.channel.k8s.io";
const MIN_STDIN_VERSION = "1.30";

const where = (r: PodRef): string =>
  `${r.namespace}/${r.pod} (container ${r.container})`;

/** An error of the library or of the socket, as one line that names what was addressed. */
function failure(
  what: string,
  at: string,
  e: unknown,
  target: KubeTarget,
): Error {
  const err = e as {
    code?: number;
    body?: unknown;
    message?: string;
    command?: string;
    name?: string;
  };
  if (err.name === "ExecCredentialPluginDeniedError")
    return new Error(
      `kube ${what} ${at}: the context's sign-in program \`${err.command}\` was not run: allow it with \`transport.kube.allowExecPlugins: true\``,
    );
  const body =
    typeof err.body === "string"
      ? err.body
      : err.body && typeof err.body === "object"
        ? JSON.stringify(err.body)
        : "";
  let reason = err.message ?? String(e);
  // The library's ApiException: `HTTP-Code: 401\nMessage: Unauthorized\nBody: …\nHeaders: …`.
  const line = /^Message: (.*)$/m.exec(reason);
  if (line) reason = line[1]!;
  try {
    const parsed = JSON.parse(body) as { message?: string };
    if (parsed.message) reason = parsed.message;
  } catch {
    // not JSON: the library's own message stands
  }
  const code = typeof err.code === "number" ? ` (HTTP ${err.code})` : "";
  const hint =
    err.code === 401 || err.code === 403
      ? `; the kubeconfig's user (context ${target.context ?? "current"}) may not do this`
      : "";
  return new Error(
    `kube ${what} ${at}${code}: ${sharedMasker.mask(reason)}${hint}`,
  );
}

/** The exit code a command's status frame (the exec subresource's channel 3) carries. */
function exitCodeOf(status: ClientNode.V1Status, at: string): number {
  if (status.status === "Success") return 0;
  const cause = status.details?.causes?.find((c) => c.reason === "ExitCode");
  const code = Number(cause?.message);
  if (cause && Number.isInteger(code)) return code;
  throw new Error(
    `kube exec ${at}: ${sharedMasker.mask(status.message ?? "the command did not finish")}`,
  );
}

/** Both promises, awaited to the end; the first one's failure is thrown. */
async function settled<A, B>(
  both: readonly [Promise<A>, Promise<B>],
): Promise<[A, B]> {
  const [a, b] = await Promise.allSettled(both);
  if (a.status === "rejected") throw a.reason;
  if (b.status === "rejected") throw b.reason;
  return [a.value, b.value];
}

/**
 * A writable that hands the masked lines it is given to `out`, whole lines at a time. `flush` writes the
 * last, unterminated line: the writable does it when it ends, and the caller does it when the source is
 * cut short (a stopped log).
 */
function maskedLines(out: Writable): { sink: Writable; flush: () => void } {
  let rest = "";
  const flush = () => {
    if (rest) out.write(sharedMasker.mask(rest));
    rest = "";
  };
  const sink = new Writable({
    write(chunk: Buffer, _enc, cb) {
      rest += chunk.toString("utf8");
      const lines = rest.split("\n");
      rest = lines.pop() ?? "";
      for (const l of lines) out.write(`${sharedMasker.mask(l)}\n`);
      cb();
    },
    final(cb) {
      flush();
      cb();
    },
  });
  return { sink, flush };
}

/** The body of a refusal, read to the end (at most 64 KiB) as text. */
async function bodyOf(res: http.IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of res as AsyncIterable<Buffer>) {
    chunks.push(c);
    size += c.length;
    if (size > 65_536) break;
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** The transport for one cluster: the kubeconfig file, the context, and the policy on sign-in programs. */
export function kubeTransport(
  target: KubeTarget,
  deps: KubeTransportDeps = {},
): KubeTransport {
  const load = deps.load ?? loadClientLib;
  const sleep =
    deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = deps.now ?? Date.now;
  const env = deps.env ?? process.env;

  let loaded:
    | Promise<{
        k8s: typeof ClientNode;
        ws: typeof WebSocketHandler;
        kc: ClientNode.KubeConfig;
      }>
    | undefined;
  const client = () =>
    (loaded ??= (async () => {
      const { k8s, WebSocketHandler: ws } = await load();
      const kc = new k8s.KubeConfig();
      kc.loadFromFile(target.kubeconfig);
      if (target.context) kc.setCurrentContext(target.context);
      // The library reads a proxy only from the kubeconfig's `proxy-url`; a sandbox's is in the environment.
      const cluster = kc.getCurrentCluster();
      if (cluster && !cluster.proxyUrl) {
        const proxy = proxyFromEnv(cluster.server, env);
        if (proxy) (cluster as { proxyUrl?: string }).proxyUrl = proxy;
      }
      kc.setExecCredentialPluginPolicy({
        credentialPluginPolicy: target.allowExecPlugins
          ? "AllowAll"
          : "DenyAll",
      });
      return { k8s, ws, kc };
    })());

  /** The Exec/Attach handler, with sinks of its own for the library's close frames (never `process.stdout`). */
  const handler = async () => {
    const { k8s, ws, kc } = await client();
    const sink = () => new PassThrough();
    return {
      k8s,
      kc,
      socket: new ws(kc, undefined, {
        stdin: sink(),
        stdout: sink(),
        stderr: sink(),
      }),
    };
  };

  /** Runs one exec on the cluster and settles with the command's exit code. */
  async function run(
    ref: PodRef,
    command: readonly string[],
    streams: {
      stdout: Writable;
      stderr: Writable | null;
      stdin: Readable | null;
      tty: boolean;
    },
    timeoutMs?: number,
  ): Promise<number> {
    const at = where(ref);
    let conn: Socket;
    let status: ClientNode.V1Status | undefined;
    let state: KubeExecState = kubeExecMachine.initial;
    // The first event that ends the call wins; the machine refuses what the socket says after it.
    const move = (event: KubeExecEvent): KubeExecState | undefined => {
      const r = step(kubeExecMachine, state, event);
      if (!r.ok) return undefined;
      state = r.state;
      return r.state;
    };
    try {
      const { k8s, kc, socket } = await handler();
      const exec = new k8s.Exec(kc, socket);
      conn = (await exec.exec(
        ref.namespace,
        ref.pod,
        ref.container,
        [...command],
        streams.stdout,
        streams.stderr,
        streams.stdin,
        streams.tty,
        (s) => {
          status = s;
          move("status");
        },
      )) as unknown as Socket;
    } catch (e) {
      throw failure("exec", at, e, target);
    }
    return new Promise<number>((resolve, reject) => {
      const timer =
        timeoutMs === undefined
          ? undefined
          : setTimeout(() => {
              if (move("deadline") === undefined) return;
              conn.close();
              reject(
                new Error(`kube exec ${at}: no answer in ${timeoutMs} ms`),
              );
            }, timeoutMs);
      conn.on("error", (e) => {
        if (move("error") === undefined) return;
        clearTimeout(timer);
        reject(failure("exec", at, e, target));
      });
      conn.on("close", () => {
        const ended = move("close");
        if (ended === undefined) return;
        clearTimeout(timer);
        try {
          if (ended !== "exited" || !status) {
            // The v4 protocol ends a command's input by closing the connection, and the answer goes with it.
            if (conn.protocol !== CLOSES_STDIN && streams.stdin?.readableEnded)
              throw new Error(
                `kube exec ${at}: the connection closed when the command's input ended, before it reported how it ended: the cluster answered with the \`${conn.protocol || "channel.k8s.io"}\` exec protocol, which can only end input by closing the connection; input that ends needs \`${CLOSES_STDIN}\` (Kubernetes ${MIN_STDIN_VERSION} or later)`,
              );
            throw new Error(
              `kube exec ${at}: the connection closed before the command reported how it ended`,
            );
          }
          resolve(exitCodeOf(status, at));
        } catch (e) {
          reject(e as Error);
        }
      });
    });
  }

  const transport: KubeTransport = {
    async exec(ref, command, opts = {}) {
      const out: Buffer[] = [];
      const err: Buffer[] = [];
      const collect = (into: Buffer[]) =>
        new Writable({
          write(chunk: Buffer, _enc, cb) {
            into.push(chunk);
            cb();
          },
        });
      const stdin =
        opts.stdin === undefined
          ? null
          : new PassThrough().end(Buffer.from(opts.stdin));
      const code = await run(
        ref,
        command,
        { stdout: collect(out), stderr: collect(err), stdin, tty: false },
        opts.timeoutMs,
      );
      return {
        code,
        stdout: Buffer.concat(out).toString("utf8"),
        stderr: Buffer.concat(err).toString("utf8"),
      };
    },

    shell(ref, command, io) {
      return run(ref, command, {
        stdout: io.stdout,
        stderr: io.tty ? null : io.stderr,
        stdin: io.stdin,
        tty: io.tty,
      });
    },

    async attach(ref, io) {
      const at = where(ref);
      let conn: Socket;
      try {
        const { k8s, kc, socket } = await handler();
        conn = (await new k8s.Attach(kc, socket).attach(
          ref.namespace,
          ref.pod,
          ref.container,
          io.stdout,
          io.tty ? null : io.stderr,
          io.stdin,
          io.tty,
        )) as unknown as Socket;
      } catch (e) {
        throw failure("attach", at, e, target);
      }
      await new Promise<void>((resolve, reject) => {
        conn.on("error", (e) => reject(failure("attach", at, e, target)));
        conn.on("close", () => resolve());
      });
    },

    async logs(ref, opts, out) {
      const at = where(ref);
      const { sink, flush } = maskedLines(out);
      let req: http.ClientRequest | undefined;
      let res: http.IncomingMessage;
      try {
        const { kc } = await client();
        const cluster = kc.getCurrentCluster();
        if (!cluster) throw new Error("the kubeconfig names no cluster");
        const url = new URL(
          `${cluster.server.replace(/\/+$/, "")}/api/v1/namespaces/${encodeURIComponent(ref.namespace)}/pods/${encodeURIComponent(ref.pod)}/log`,
        );
        url.searchParams.set("container", ref.container);
        url.searchParams.set("follow", String(opts.follow === true));
        url.searchParams.set("previous", String(opts.previous === true));
        // Sent for zero too: the client library leaves a falsy `tailLines` out, and the whole log comes back.
        if (opts.tail !== undefined)
          url.searchParams.set("tailLines", String(opts.tail));
        const request: https.RequestOptions = { method: "GET" };
        await kc.applyToHTTPSOptions(request);
        request.headers = { ...request.headers, accept: "text/plain" };
        res = await new Promise<http.IncomingMessage>((resolve, reject) => {
          const r = (url.protocol === "https:" ? https : http).request(
            url,
            request,
            resolve,
          );
          req = r;
          r.on("error", reject);
          r.end();
        });
        if (res.statusCode !== 200) {
          const body = await bodyOf(res);
          res.destroy();
          throw {
            code: res.statusCode,
            body,
            message: res.statusMessage ?? "the log was refused",
          };
        }
      } catch (e) {
        req?.destroy();
        throw failure("logs", at, e, target);
      }
      let stopped = false;
      const done = pipeline(res, sink).then(
        () => undefined,
        (e: Error) => {
          // A stop ends the stream under the pipeline: that is the normal end of a followed log.
          if (stopped) return flush();
          throw new Error(
            `kube logs ${at}: the log stream broke (${sharedMasker.mask(e.message)})`,
          );
        },
      );
      // A caller that only stops the stream never reads `done`: its failure is then not an unhandled one.
      done.catch(() => undefined);
      return {
        stop: () => {
          stopped = true;
          req?.destroy();
          res.destroy();
        },
        done,
      };
    },

    async status(host, project) {
      const namespace = podNamespace(host, project);
      try {
        const { k8s, kc } = await client();
        const labelSelector = `app.kubernetes.io/managed-by=${MANAGED_BY},app.kubernetes.io/part-of=${host},app.kubernetes.io/instance=${project}`;
        // Both reads are settled before either failure is reported: no request outlives the call.
        const [sets, pods] = await settled([
          kc.makeApiClient(k8s.AppsV1Api).listNamespacedStatefulSet({
            namespace,
            labelSelector,
          }),
          kc.makeApiClient(k8s.CoreV1Api).listNamespacedPod({
            namespace,
            labelSelector,
          }),
        ]);
        return podStatus(host, project, sets, pods);
      } catch (e) {
        // A pod that is not provisioned has no namespace yet: that is "nothing ready", not a failure.
        if ((e as { code?: number }).code === 404)
          return podStatus(host, project, {}, {});
        throw failure("status", namespace, e, target);
      }
    },

    async waitReady(host, project, opts = {}) {
      const timeoutMs = opts.timeoutMs ?? 300_000;
      const intervalMs = opts.intervalMs ?? 2_000;
      const deadline = now() + timeoutMs;
      const run = phase(pollMachine);
      for (;;) {
        const s = await transport.status(host, project);
        run.fire(s.ready ? "probe_ok" : "probe_failed", {
          more: now() < deadline,
        });
        if (run.state === "ready") return s;
        if (run.state === "exhausted")
          throw new Error(
            `kube wait ${s.namespace}: not ready after ${Math.round(timeoutMs / 1000)} s: ${
              s.workloads.length
                ? describeStatus(s).join("; ")
                : "nothing is provisioned"
            }`,
          );
        await sleep(intervalMs);
      }
    },
  };
  return transport;
}
