import * as fs from "node:fs";
import { execFileSync } from "node:child_process";
import { addAbortListener } from "node:events";
import * as http from "node:http";
import * as https from "node:https";
import * as net from "node:net";
import type { AddressInfo } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { PassThrough, Writable } from "node:stream";
import { WebSocketServer, type WebSocket } from "ws";
import { sharedMasker } from "../src/providers/secrets/mask.js";
import { HostSpecSchema, type HostSpecInput } from "../src/schema/host.js";
import { runKubeShell } from "../src/container/shell.js";
import { proxyFromEnv } from "../src/transport/env-proxy.js";
import { kubeTargetOf } from "../src/transport/kubeconfig.js";
import {
  kubeTransport,
  type KubeTransport,
  type PodRef,
} from "../src/transport/kube.js";

/**
 * THE `kube` TRANSPORT against a fake API server: an HTTP server that answers the list reads of a pod's
 * status and a container's log, and a WebSocket endpoint that speaks the `v5.channel.k8s.io` or the
 * `v4.channel.k8s.io` protocol of `pods/exec` and `pods/attach` (channel 0 stdin, 1 stdout, 2 stderr,
 * 3 status, 4 resize; v5 adds 255, which closes a channel) as the test chooses. What is proved: a command's
 * output and exit code come back over the API alone (a bearer token from the kubeconfig, no ssh, no
 * binary), stdin and a terminal reach the command, a log is masked, a wait polls the status until the
 * pod is ready, and a kubeconfig that signs in by running a program is refused unless the host allows it
 * (and the program never runs when it is not allowed). A followed log is stopped, or cut by the server,
 * without an uncaught error; the proxy of the environment carries the REST calls and the sockets; input
 * to a command is refused on a cluster that only speaks v4, where it would lose the command's output.
 */

// The client library fetches with undici, which reads `Symbol.dispose` off the disposables of Node's own
// modules. Jest's sandbox is a fresh realm without that symbol, so a native disposable names it here.
if (!(Symbol as { dispose?: symbol }).dispose) {
  const native = addAbortListener(
    new AbortController().signal,
    () => undefined,
  );
  Object.defineProperty(Symbol, "dispose", {
    value: Object.getOwnPropertySymbols(native)[0],
  });
}

interface Seen {
  method: string;
  url: string;
  auth: string | undefined;
}

interface Api {
  url: string;
  seen: Seen[];
  /** The `pods/exec` or `pods/attach` sockets opened: path, query and every frame the client sent. */
  sockets: { path: string; query: URLSearchParams; frames: Buffer[] }[];
  /** What the next statefulset/pod lists answer, by namespace. */
  namespaces: Map<string, { sets: unknown[]; pods: unknown[] }>;
  logs: Map<string, string>;
  /** The followed logs the server holds open (`follow=true`), to be ended or cut by a test. */
  openLogs: http.ServerResponse[];
  /** The exec protocols the server speaks; default v5 and v4, so a client's first choice (v5) wins. */
  protocols: string[];
  close: () => Promise<void>;
}

const TOKEN = "fake-api-token";

/** A throwaway certificate for 127.0.0.1: the kubeconfig names it as the cluster's CA, as a real one does. */
const TLS = (() => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "hq-kube-tls-"));
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-days",
      "1",
      "-keyout",
      path.join(d, "key.pem"),
      "-out",
      path.join(d, "cert.pem"),
      "-subj",
      "/CN=127.0.0.1",
      "-addext",
      "subjectAltName=IP:127.0.0.1",
    ],
    { stdio: "ignore" },
  );
  const out = {
    key: fs.readFileSync(path.join(d, "key.pem")),
    cert: fs.readFileSync(path.join(d, "cert.pem")),
  };
  fs.rmSync(d, { recursive: true, force: true });
  return out;
})();

const frame = (channel: number, data: string | Buffer): Buffer =>
  Buffer.concat([Buffer.from([channel]), Buffer.from(data)]);

const exitStatus = (code: number): Buffer =>
  frame(
    3,
    JSON.stringify(
      code === 0
        ? { kind: "Status", status: "Success" }
        : {
            kind: "Status",
            status: "Failure",
            reason: "NonZeroExitCode",
            message: `command terminated with exit code ${code}`,
            details: {
              causes: [{ reason: "ExitCode", message: String(code) }],
            },
          },
    ),
  );

/** What the fake container does for each command, keyed by the first word of the command. */
function behave(
  command: string[],
  ws: WebSocket,
  query: URLSearchParams,
  received: (cb: (data: Buffer) => void) => void,
  attached = false,
): void {
  if (attached) {
    // The container's main process: it says it is there, echoes what it is sent, and ends on `quit`.
    ws.send(frame(1, "attached\n"));
    received((data) => {
      if (data[0] !== 0) return;
      const text = data.subarray(1).toString();
      if (text.startsWith("quit")) ws.close();
      else ws.send(frame(1, `echo: ${text}`));
    });
    return;
  }
  const [program] = command;
  if (query.get("container") === "gone") {
    ws.send(
      frame(
        3,
        JSON.stringify({
          kind: "Status",
          status: "Failure",
          reason: "InternalError",
          message: "error executing command in container: container not found",
        }),
      ),
    );
    ws.close();
    return;
  }
  switch (program) {
    case "hello":
      ws.send(frame(1, "hello from the pod\n"));
      ws.send(frame(2, "a warning\n"));
      ws.send(exitStatus(0));
      ws.close();
      return;
    case "fail":
      ws.send(frame(2, "boom\n"));
      ws.send(exitStatus(3));
      ws.close();
      return;
    case "cat": {
      // Answers after its input ends: the v5 frame that closes stdin (channel 255, stream 0), and a moment
      // later, as a real command does. On v4 the client's whole socket closes first, which loses the answer.
      let input = Buffer.alloc(0);
      received((data) => {
        if (data[0] === 0) input = Buffer.concat([input, data.subarray(1)]);
        if (data[0] === 255 && data[1] === 0)
          setTimeout(() => {
            ws.send(frame(1, input));
            ws.send(exitStatus(0));
            ws.close();
          }, 100);
      });
      return;
    }
    case "runuser":
      // `runuser -l <user> -c <script>`: what `container shell` sends on a cluster.
      ws.send(frame(1, `ran: ${command.slice(1).join(" ")}\n`));
      ws.send(exitStatus(0));
      ws.close();
      return;
    case "login":
      // A terminal: output, then the command ends when the client sends `exit`.
      ws.send(frame(1, "$ "));
      received((data) => {
        if (data[0] === 0 && data.subarray(1).toString().startsWith("exit")) {
          ws.send(exitStatus(7));
          ws.close();
        }
      });
      return;
    case "hang":
      return;
    default:
      ws.send(exitStatus(127));
      ws.close();
  }
}

async function fakeApi(): Promise<Api> {
  const api: Api = {
    url: "",
    seen: [],
    sockets: [],
    namespaces: new Map(),
    logs: new Map(),
    openLogs: [],
    protocols: ["v5.channel.k8s.io", "v4.channel.k8s.io"],
    close: async () => undefined,
  };
  const server = https.createServer(TLS, (req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    api.seen.push({
      method: req.method ?? "",
      url: url.pathname + url.search,
      auth: req.headers.authorization,
    });
    const send = (code: number, body: unknown, type = "application/json") => {
      res.writeHead(code, { "content-type": type });
      res.end(typeof body === "string" ? body : JSON.stringify(body));
    };
    if (req.headers.authorization !== `Bearer ${TOKEN}`)
      return send(401, {
        kind: "Status",
        status: "Failure",
        code: 401,
        message: "Unauthorized",
      });
    const list =
      /^\/(?:apis\/apps\/v1|api\/v1)\/namespaces\/([^/]+)\/(statefulsets|pods)$/.exec(
        url.pathname,
      );
    if (list) {
      const ns = api.namespaces.get(list[1]!);
      if (!ns)
        return send(404, {
          kind: "Status",
          status: "Failure",
          code: 404,
          reason: "NotFound",
          message: `namespaces "${list[1]}" not found`,
        });
      return send(200, {
        kind: list[2] === "pods" ? "PodList" : "StatefulSetList",
        items: list[2] === "pods" ? ns.pods : ns.sets,
      });
    }
    const log = /^\/api\/v1\/namespaces\/([^/]+)\/pods\/([^/]+)\/log$/.exec(
      url.pathname,
    );
    if (log) {
      const text = api.logs.get(
        `${log[1]}/${log[2]}/${url.searchParams.get("container")}`,
      );
      if (text === undefined)
        return send(404, {
          kind: "Status",
          status: "Failure",
          code: 404,
          message: `pods "${log[2]}" not found`,
        });
      const tail = url.searchParams.get("tailLines");
      const lines = text.split("\n").filter((l) => l !== "");
      const shown =
        tail === null ? lines : lines.slice(lines.length - Number(tail));
      if (url.searchParams.get("follow") === "true") {
        // A followed log stays open: what is there now, then silence until the test ends or cuts it.
        res.writeHead(200, { "content-type": "text/plain" });
        res.write(shown.length ? `${shown.join("\n")}\n` : "");
        api.openLogs.push(res);
        return;
      }
      return send(
        200,
        shown.length ? `${shown.join("\n")}\n` : "",
        "text/plain",
      );
    }
    send(404, {
      kind: "Status",
      status: "Failure",
      code: 404,
      message: "no such path",
    });
  });
  const wss = new WebSocketServer({
    noServer: true,
    // The server picks the first protocol of the client's offer it speaks, as the API server does.
    handleProtocols: (offered) =>
      [...offered].find((p) => api.protocols.includes(p)) ?? false,
  });
  server.on("upgrade", (req, socket, head) => {
    const url = new URL(req.url ?? "/", "http://x");
    api.seen.push({
      method: "UPGRADE",
      url: url.pathname + url.search,
      auth: req.headers.authorization,
    });
    const ok =
      /^\/api\/v1\/namespaces\/([^/]+)\/pods\/([^/]+)\/(exec|attach)$/.exec(
        url.pathname,
      );
    if (req.headers.authorization !== `Bearer ${TOKEN}` || !ok) {
      socket.write(
        `HTTP/1.1 ${ok ? 401 : 404} ${ok ? "Unauthorized" : "Not Found"}\r\nConnection: close\r\n\r\n`,
      );
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      const entry = {
        path: url.pathname,
        query: url.searchParams,
        frames: [] as Buffer[],
      };
      api.sockets.push(entry);
      const listeners: ((data: Buffer) => void)[] = [];
      ws.on("message", (data: Buffer) => {
        entry.frames.push(data);
        for (const l of listeners) l(data);
      });
      behave(
        url.searchParams.getAll("command"),
        ws,
        url.searchParams,
        (cb) => listeners.push(cb),
        ok[3] === "attach",
      );
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  api.url = `https://127.0.0.1:${(server.address() as AddressInfo).port}`;
  api.close = () =>
    new Promise<void>((r) => {
      for (const c of wss.clients) c.terminate();
      for (const l of api.openLogs) l.destroy();
      server.closeAllConnections();
      server.close(() => r());
    });
  return api;
}

/** Waits until what a test is waiting for has happened (at most three seconds). */
async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 300; i++) {
    if (check()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error("timed out waiting");
}

const REF: PodRef = { namespace: "hq-alice", pod: "net-0", container: "lab" };

let dir: string;
let api: Api;

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "hq-kube-"));
  api = await fakeApi();
  // The sandbox's own egress proxy must not stand between the engine and a loopback API server.
  process.env.NO_PROXY = "127.0.0.1";
});
afterEach(async () => {
  await api.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

function kubeconfig(
  user: Record<string, unknown> = { token: TOKEN },
  name = "config",
): string {
  const file = path.join(dir, name);
  fs.writeFileSync(
    file,
    JSON.stringify({
      apiVersion: "v1",
      kind: "Config",
      "current-context": "kind-hq",
      clusters: [
        {
          name: "c",
          cluster: {
            server: api.url,
            "certificate-authority-data": TLS.cert.toString("base64"),
          },
        },
      ],
      users: [{ name: "u", user }],
      contexts: [{ name: "kind-hq", context: { cluster: "c", user: "u" } }],
    }),
  );
  return file;
}

const specOf = (kube?: Record<string, unknown>) =>
  HostSpecSchema.parse({
    id: "hq",
    namePrefix: "hq",
    machine: { provider: "existing" },
    runtime: "kubernetes",
    transport: { provider: "kube", ...(kube ? { kube } : {}) },
    ingress: { provider: "none" },
    access: { provider: "none" },
    secrets: { provider: "orchestrator" },
    state: { provider: "orchestrator", orchestrator: { backend: "file" } },
  } as HostSpecInput);

function transportFor(user?: Record<string, unknown>): KubeTransport {
  const file = kubeconfig(user);
  return kubeTransport(kubeTargetOf(specOf(), { KUBECONFIG: file }), {
    sleep: async () => undefined,
  });
}

const collect = () => {
  const chunks: Buffer[] = [];
  const stream = new Writable({
    write(c: Buffer, _e, cb) {
      chunks.push(c);
      cb();
    },
  });
  return { stream, text: () => Buffer.concat(chunks).toString("utf8") };
};

const V5 = "v5.channel.k8s.io";
const V4 = "v4.channel.k8s.io";

describe.each([V5, V4])("exec over the cluster's API (%s)", (protocol) => {
  beforeEach(() => {
    api.protocols = [protocol];
  });

  it("runs a command and answers its stdout, stderr and exit code, with the kubeconfig's token", async () => {
    const r = await transportFor().exec(REF, ["hello", "world"]);
    expect(r).toEqual({
      code: 0,
      stdout: "hello from the pod\n",
      stderr: "a warning\n",
    });
    const up = api.seen.find((s) => s.method === "UPGRADE")!;
    expect(up.auth).toBe(`Bearer ${TOKEN}`);
    const q = api.sockets[0]!.query;
    expect(api.sockets[0]!.path).toBe(
      "/api/v1/namespaces/hq-alice/pods/net-0/exec",
    );
    expect(q.get("container")).toBe("lab");
    expect(q.getAll("command")).toEqual(["hello", "world"]);
    expect(q.get("tty")).toBe("false");
    expect(q.get("stdin")).toBe("false");
  });

  it("answers the command's own exit code, not an error, when it fails", async () => {
    const r = await transportFor().exec(REF, ["fail"]);
    expect(r).toEqual({ code: 3, stdout: "", stderr: "boom\n" });
  });

  if (protocol === V5)
    it("hands the command its stdin, closes it, and gets the output that follows", async () => {
      // The command answers 100 ms after its input ends: the connection must outlive the end of stdin.
      const r = await transportFor().exec(REF, ["cat"], {
        stdin: "piped in\n",
      });
      expect(r).toEqual({ code: 0, stdout: "piped in\n", stderr: "" });
      const q = api.sockets[0]!.query;
      expect(q.get("stdin")).toBe("true");
      const frames = api.sockets[0]!.frames;
      expect(
        frames.some(
          (f) => f[0] === 0 && f.subarray(1).toString() === "piped in\n",
        ),
      ).toBe(true);
      // The v5 frame that closes stdin: channel 255, stream 0.
      expect(
        frames.some((f) => f.length === 2 && f[0] === 255 && f[1] === 0),
      ).toBe(true);
    });
  else
    it("says why the output is lost, naming the pod and the version that can end input", async () => {
      // On v4 the client can only end stdin by closing the connection: the command's answer never arrives.
      await expect(
        transportFor().exec(REF, ["cat"], { stdin: "piped in\n" }),
      ).rejects.toThrow(
        /kube exec hq-alice\/net-0 \(container lab\): the connection closed when the command's input ended.*`v4\.channel\.k8s\.io` exec protocol.*`v5\.channel\.k8s\.io` \(Kubernetes 1\.30 or later\)/,
      );
    });

  it("names the namespace, pod and container when the API refuses the connection", async () => {
    const noPod = kubeTransport(
      kubeTargetOf(specOf(), { KUBECONFIG: kubeconfig({ token: "wrong" }) }),
    );
    await expect(noPod.exec(REF, ["hello"])).rejects.toThrow(
      /kube exec hq-alice\/net-0 \(container lab\)/,
    );
  });

  it("is an error that names the pod when the container is not there", async () => {
    await expect(
      transportFor().exec({ ...REF, container: "gone" }, ["hello"]),
    ).rejects.toThrow(
      /kube exec hq-alice\/net-0 \(container gone\): error executing command in container: container not found/,
    );
  });

  it("gives up with a message when the command never answers in time", async () => {
    await expect(
      transportFor().exec(REF, ["hang"], { timeoutMs: 100 }),
    ).rejects.toThrow(
      /kube exec hq-alice\/net-0 \(container lab\): no answer in 100 ms/,
    );
  });

  it("makes no request of any kind but to the API server", async () => {
    await transportFor().exec(REF, ["hello"]);
    expect(api.seen.every((s) => s.auth === `Bearer ${TOKEN}`)).toBe(true);
    expect(api.seen.map((s) => s.url.split("?")[0])).toEqual([
      "/api/v1/namespaces/hq-alice/pods/net-0/exec",
    ]);
  });
});

describe.each([V5, V4])("a shell over the cluster's API (%s)", (protocol) => {
  beforeEach(() => {
    api.protocols = [protocol];
  });

  it("asks for a terminal, carries the person's keystrokes and answers the shell's exit code", async () => {
    const stdin = new PassThrough();
    const out = collect();
    const err = collect();
    const done = transportFor().shell(REF, ["login", "-l"], {
      stdin,
      stdout: out.stream,
      stderr: err.stream,
      tty: true,
    });
    await new Promise((r) => setTimeout(r, 150));
    stdin.write("exit\n");
    expect(await done).toBe(7);
    expect(out.text()).toBe("$ ");
    const q = api.sockets[0]!.query;
    expect(q.get("tty")).toBe("true");
    expect(q.get("stdin")).toBe("true");
    // On a terminal the server merges stderr into stdout, so the client does not ask for it.
    expect(q.get("stderr")).toBe("false");
    expect(
      api.sockets[0]!.frames.some(
        (f) => f[0] === 0 && f.subarray(1).toString() === "exit\n",
      ),
    ).toBe(true);
  });

  it("without a terminal, keeps stderr apart", async () => {
    const out = collect();
    const err = collect();
    const code = await transportFor().shell(REF, ["fail"], {
      stdin: new PassThrough(),
      stdout: out.stream,
      stderr: err.stream,
      tty: false,
    });
    expect(code).toBe(3);
    expect(err.text()).toBe("boom\n");
    expect(api.sockets[0]!.query.get("stderr")).toBe("true");
  });

  it("sends the terminal's size when it opens and again when it is resized", async () => {
    const stdin = new PassThrough();
    const out = Object.assign(collect().stream, { rows: 24, columns: 80 });
    const done = transportFor().shell(REF, ["login", "-l"], {
      stdin,
      stdout: out,
      stderr: collect().stream,
      tty: true,
    });
    await new Promise((r) => setTimeout(r, 150));
    out.rows = 40;
    out.columns = 132;
    out.emit("resize");
    await new Promise((r) => setTimeout(r, 150));
    stdin.write("exit\n");
    expect(await done).toBe(7);
    const sizes = api.sockets[0]!.frames.filter((f) => f[0] === 4).map((f) =>
      JSON.parse(f.subarray(1).toString()),
    );
    expect(sizes).toEqual([
      { height: 24, width: 80 },
      { height: 40, width: 132 },
    ]);
  });

  if (protocol === V5)
    it("without a terminal, takes piped input to its end and still gets the answer", async () => {
      const out = collect();
      const stdin = new PassThrough();
      const done = transportFor().shell(REF, ["cat"], {
        stdin,
        stdout: out.stream,
        stderr: collect().stream,
        tty: false,
      });
      stdin.end("from a pipe\n");
      expect(await done).toBe(0);
      expect(out.text()).toBe("from a pipe\n");
    });
  else
    it("without a terminal, refuses piped input on a cluster that cannot end it", async () => {
      const stdin = new PassThrough();
      const done = transportFor().shell(REF, ["cat"], {
        stdin,
        stdout: collect().stream,
        stderr: collect().stream,
        tty: false,
      });
      stdin.end("from a pipe\n");
      await expect(done).rejects.toThrow(
        /kube exec hq-alice\/net-0 \(container lab\): .*`v5\.channel\.k8s\.io` \(Kubernetes 1\.30 or later\)/,
      );
    });
});

describe("the container shell, from the verb's own code through the transport", () => {
  it("runs the login command as the repository's user over the API and answers its exit code", async () => {
    const stdout = collect();
    const code = await runKubeShell(
      specOf(),
      {
        ref: REF,
        user: "dev",
        dir: "/work/app",
        label: "acme/app",
      },
      { command: ["echo", "hi"], tty: false },
      { env: { KUBECONFIG: kubeconfig() } },
      {
        stdin: new PassThrough(),
        stdout: stdout.stream,
        stderr: collect().stream,
      },
    );
    expect(code).toBe(0);
    expect(stdout.text()).toBe(
      "ran: -l dev -c cd '/work/app' && exec 'echo' 'hi'\n",
    );
    expect(api.sockets[0]!.path).toBe(
      "/api/v1/namespaces/hq-alice/pods/net-0/exec",
    );
  });
});

describe("attach over the cluster's API", () => {
  it("carries input to the main process, shows what it prints, and settles when the connection closes", async () => {
    const stdin = new PassThrough();
    const out = collect();
    const done = transportFor().attach(REF, {
      stdin,
      stdout: out.stream,
      stderr: collect().stream,
      tty: false,
    });
    await new Promise((r) => setTimeout(r, 150));
    stdin.write("ping\n");
    await new Promise((r) => setTimeout(r, 150));
    stdin.write("quit\n");
    await done;
    expect(out.text()).toBe("attached\necho: ping\n");
    const s = api.sockets[0]!;
    expect(s.path).toBe("/api/v1/namespaces/hq-alice/pods/net-0/attach");
    expect(s.query.get("container")).toBe("lab");
    expect(s.query.get("stdin")).toBe("true");
    expect(s.query.get("tty")).toBe("false");
  });

  it("asks for a terminal and leaves stderr to it", async () => {
    const stdin = new PassThrough();
    const done = transportFor().attach(REF, {
      stdin,
      stdout: collect().stream,
      stderr: collect().stream,
      tty: true,
    });
    await new Promise((r) => setTimeout(r, 150));
    stdin.write("quit\n");
    await done;
    const q = api.sockets[0]!.query;
    expect(q.get("tty")).toBe("true");
    expect(q.get("stderr")).toBe("false");
  });

  it("names the pod when the API refuses it", async () => {
    const t = kubeTransport(
      kubeTargetOf(specOf(), { KUBECONFIG: kubeconfig({ token: "wrong" }) }),
    );
    await expect(
      t.attach(REF, {
        stdin: new PassThrough(),
        stdout: collect().stream,
        stderr: collect().stream,
        tty: false,
      }),
    ).rejects.toThrow(/kube attach hq-alice\/net-0 \(container lab\)/);
  });
});

describe("logs over the cluster's API", () => {
  it("writes the log with secrets masked, and only the tail when asked", async () => {
    sharedMasker.add(["ghp_not-a-real-token-value"]);
    api.logs.set(
      "hq-alice/net-0/lab",
      "one\ntwo with ghp_not-a-real-token-value inside\nthree\n",
    );
    const out = collect();
    const s = await transportFor().logs(REF, { tail: 2 }, out.stream);
    await s.done;
    expect(out.text()).not.toContain("ghp_not-a-real-token-value");
    expect(out.text().split("\n").filter(Boolean)).toHaveLength(2);
    expect(out.text()).toContain("three");
    const read = api.seen.find((x) => x.url.includes("/log"))!;
    expect(read.url).toContain("container=lab");
    expect(read.url).toContain("tailLines=2");
    expect(read.auth).toBe(`Bearer ${TOKEN}`);
  });

  it("sends the tail even when it is zero, and shows nothing then", async () => {
    api.logs.set("hq-alice/net-0/lab", "one\ntwo\n");
    const out = collect();
    await (
      await transportFor().logs(REF, { tail: 0 }, out.stream)
    ).done;
    expect(out.text()).toBe("");
    expect(api.seen.find((x) => x.url.includes("/log"))!.url).toContain(
      "tailLines=0",
    );
  });

  it("asks for no tail unless it is given, and for the previous instance when told to", async () => {
    api.logs.set("hq-alice/net-0/lab", "one\ntwo\n");
    const out = collect();
    await (
      await transportFor().logs(REF, { previous: true }, out.stream)
    ).done;
    expect(out.text()).toBe("one\ntwo\n");
    const url = api.seen.find((x) => x.url.includes("/log"))!.url;
    expect(url).toContain("previous=true");
    expect(url).toContain("follow=false");
    expect(url).not.toContain("tailLines");
  });

  it("keeps a followed log open, shows what follows, and a stop is a normal end that still writes the last line", async () => {
    api.logs.set("hq-alice/net-0/lab", "first\n");
    const out = collect();
    const s = await transportFor().logs(REF, { follow: true }, out.stream);
    await until(() => out.text() === "first\n");
    // A line the server has not finished when the reader stops: it is written, masked, not lost.
    api.openLogs[0]!.write("second\nunfinished");
    await until(() => out.text() === "first\nsecond\n");
    s.stop();
    await s.done;
    expect(out.text()).toBe("first\nsecond\nunfinished");
    expect(api.seen.find((x) => x.url.includes("/log"))!.url).toContain(
      "follow=true",
    );
    // The connection is gone on the server's side too.
    await until(
      () =>
        api.openLogs[0]!.destroyed ||
        api.openLogs[0]!.writableEnded ||
        api.openLogs[0]!.socket?.destroyed === true,
    );
  });

  it("a followed log the server drops fails `done` with the pod named, and nothing is uncaught", async () => {
    api.logs.set("hq-alice/net-0/lab", "first\n");
    const out = collect();
    const s = await transportFor().logs(REF, { follow: true }, out.stream);
    await until(() => out.text() === "first\n");
    api.openLogs[0]!.socket!.destroy();
    await expect(s.done).rejects.toThrow(
      /kube logs hq-alice\/net-0 \(container lab\): the log stream broke/,
    );
    // Stopping a stream that already broke is harmless.
    expect(() => s.stop()).not.toThrow();
  });

  it("a followed log the server ends settles `done` without error", async () => {
    api.logs.set("hq-alice/net-0/lab", "only\n");
    const out = collect();
    const s = await transportFor().logs(REF, { follow: true }, out.stream);
    await until(() => out.text() === "only\n");
    api.openLogs[0]!.end("last line");
    await s.done;
    expect(out.text()).toBe("only\nlast line");
  });

  it("names the pod when the log is not there", async () => {
    await expect(
      transportFor().logs({ ...REF, pod: "nope-0" }, {}, collect().stream),
    ).rejects.toThrow(
      /kube logs hq-alice\/nope-0 \(container lab\) \(HTTP 404\)/,
    );
  });
});

const set = (name: string, ready: number) => ({
  metadata: { name },
  spec: { replicas: 1 },
  status: { readyReplicas: ready },
});
const pod = (owner: string, ready: boolean, waiting?: string) => ({
  metadata: { labels: { "app.kubernetes.io/name": owner } },
  status: {
    containerStatuses: [
      {
        name: "lab",
        ready,
        restartCount: 0,
        state: waiting ? { waiting: { reason: waiting } } : { running: {} },
      },
    ],
  },
});

describe("status and waits over the cluster's API", () => {
  it("reads the pod's workloads and what a container waits for", async () => {
    api.namespaces.set("hq-alice", {
      sets: [set("net", 0)],
      pods: [pod("net", false, "ImagePullBackOff")],
    });
    const s = await transportFor().status("hq", "alice");
    expect(s.ready).toBe(false);
    expect(s.workloads[0]).toMatchObject({
      name: "net",
      ready: false,
      containers: [{ name: "lab", waiting: "ImagePullBackOff" }],
    });
    const lists = api.seen.filter((x) => x.method === "GET");
    expect(lists.map((x) => x.url.split("?")[0]).sort()).toEqual([
      "/api/v1/namespaces/hq-alice/pods",
      "/apis/apps/v1/namespaces/hq-alice/statefulsets",
    ]);
    // Only what this pod's engine owns.
    expect(decodeURIComponent(lists[0]!.url)).toContain(
      "app.kubernetes.io/managed-by=hq,app.kubernetes.io/part-of=hq,app.kubernetes.io/instance=alice",
    );
  });

  it("a namespace that is not provisioned yet is nothing ready, not a failure", async () => {
    const s = await transportFor().status("hq", "bob");
    expect(s).toMatchObject({
      namespace: "hq-bob",
      ready: false,
      workloads: [],
    });
  });

  it("waits until every workload is ready", async () => {
    api.namespaces.set("hq-alice", {
      sets: [set("net", 0)],
      pods: [pod("net", false)],
    });
    let polls = 0;
    const t = kubeTransport(
      kubeTargetOf(specOf(), { KUBECONFIG: kubeconfig() }),
      {
        sleep: async () => {
          if (++polls === 2)
            api.namespaces.set("hq-alice", {
              sets: [set("net", 1)],
              pods: [pod("net", true)],
            });
        },
      },
    );
    const s = await t.waitReady("hq", "alice", { intervalMs: 1 });
    expect(s.ready).toBe(true);
    expect(polls).toBe(2);
  });

  it("times out with what is still waiting", async () => {
    api.namespaces.set("hq-alice", {
      sets: [set("net", 0)],
      pods: [pod("net", false, "CrashLoopBackOff")],
    });
    let clock = 0;
    const t = kubeTransport(
      kubeTargetOf(specOf(), { KUBECONFIG: kubeconfig() }),
      { sleep: async () => void (clock += 1000), now: () => clock },
    );
    await expect(
      t.waitReady("hq", "alice", { timeoutMs: 3000, intervalMs: 1000 }),
    ).rejects.toThrow(
      /kube wait hq-alice: not ready after 3 s: net waiting \(lab: CrashLoopBackOff\)/,
    );
  });

  it("explains a refusal of the kubeconfig's user", async () => {
    const t = kubeTransport(
      kubeTargetOf(specOf(), { KUBECONFIG: kubeconfig({ token: "wrong" }) }),
    );
    await expect(t.status("hq", "alice")).rejects.toThrow(
      /kube status hq-alice \(HTTP 401\): .*the kubeconfig's user \(context current\) may not do this/,
    );
  });
});

describe("sign-in programs", () => {
  const plugin = (marker: string) => {
    const script = path.join(dir, "sign-in.sh");
    fs.writeFileSync(
      script,
      `#!/bin/sh\ntouch ${marker}\nprintf '%s' '{"apiVersion":"client.authentication.k8s.io/v1","kind":"ExecCredential","status":{"token":"${TOKEN}"}}'\n`,
      { mode: 0o755 },
    );
    return {
      exec: {
        apiVersion: "client.authentication.k8s.io/v1",
        command: script,
        interactiveMode: "Never",
      },
    };
  };

  it("a context whose user runs a program is refused before anything runs, unless the host allows it", () => {
    const marker = path.join(dir, "ran");
    const file = kubeconfig(plugin(marker));
    expect(() => kubeTargetOf(specOf(), { KUBECONFIG: file })).toThrow(
      /runs the program `.*sign-in\.sh` to sign in .*transport\.kube\.allowExecPlugins: true/,
    );
    expect(fs.existsSync(marker)).toBe(false);
  });

  it("runs it, and only then, when the host allows it", async () => {
    const marker = path.join(dir, "ran");
    const file = kubeconfig(plugin(marker));
    const target = kubeTargetOf(specOf({ allowExecPlugins: true }), {
      KUBECONFIG: file,
    });
    expect(target.allowExecPlugins).toBe(true);
    const s = await kubeTransport(target).status("hq", "nobody");
    expect(s.ready).toBe(false);
    expect(fs.existsSync(marker)).toBe(true);
    expect(api.seen.every((x) => x.auth === `Bearer ${TOKEN}`)).toBe(true);
  });

  it("the client library itself is told to run none when the host does not allow one", async () => {
    // Past the engine's own refusal (a target built by hand), the library still will not start the program.
    const marker = path.join(dir, "ran");
    const file = kubeconfig(plugin(marker));
    const t = kubeTransport({ kubeconfig: file, allowExecPlugins: false });
    await expect(t.status("hq", "alice")).rejects.toThrow(
      /kube status hq-alice: the context's sign-in program `.*sign-in\.sh` was not run: allow it with `transport\.kube\.allowExecPlugins: true`/,
    );
    expect(fs.existsSync(marker)).toBe(false);
  });
});

describe("the context", () => {
  it("is the one the host names, else the file's current one", async () => {
    const file = path.join(dir, "two");
    fs.writeFileSync(
      file,
      JSON.stringify({
        apiVersion: "v1",
        kind: "Config",
        "current-context": "dead",
        clusters: [
          { name: "dead", cluster: { server: "https://127.0.0.1:1" } },
          {
            name: "live",
            cluster: {
              server: api.url,
              "certificate-authority-data": TLS.cert.toString("base64"),
            },
          },
        ],
        users: [{ name: "u", user: { token: TOKEN } }],
        contexts: [
          { name: "dead", context: { cluster: "dead", user: "u" } },
          { name: "live", context: { cluster: "live", user: "u" } },
        ],
      }),
    );
    const target = kubeTargetOf(specOf({ context: "live" }), {
      KUBECONFIG: file,
    });
    expect(target.context).toBe("live");
    await expect(
      kubeTransport(target).status("hq", "x"),
    ).resolves.toMatchObject({
      ready: false,
    });
    expect(api.seen).toHaveLength(2);
  });
});

describe("an HTTPS proxy of the environment", () => {
  interface ProxyServer {
    url: string;
    connects: string[];
    close: () => Promise<void>;
  }
  /** An HTTP proxy that tunnels CONNECT, the way a sandbox's egress proxy does, and records the targets. */
  async function connectProxy(): Promise<ProxyServer> {
    const connects: string[] = [];
    const sockets = new Set<import("node:stream").Duplex>();
    const server = http.createServer((_req, res) => {
      res.writeHead(405).end();
    });
    server.on("connect", (req, client, head) => {
      connects.push(req.url ?? "");
      const [host, port] = (req.url ?? "").split(":");
      const upstream = net.connect(Number(port), host, () => {
        client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        upstream.write(head);
        upstream.pipe(client);
        client.pipe(upstream);
      });
      sockets.add(client).add(upstream);
      upstream.on("error", () => client.destroy());
      client.on("error", () => upstream.destroy());
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    return {
      url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      connects,
      close: () =>
        new Promise<void>((r) => {
          for (const c of sockets) c.destroy();
          server.close(() => r());
        }),
    };
  }

  const via = (env: NodeJS.ProcessEnv) =>
    kubeTransport(kubeTargetOf(specOf(), { KUBECONFIG: kubeconfig() }), {
      env,
    });

  it("carries the REST calls and the exec socket when the kubeconfig names no proxy", async () => {
    const proxy = await connectProxy();
    try {
      api.namespaces.set("hq-alice", {
        sets: [set("net", 1)],
        pods: [pod("net", true)],
      });
      const t = via({ HTTPS_PROXY: proxy.url, NO_PROXY: "" });
      expect((await t.status("hq", "alice")).ready).toBe(true);
      const afterRest = proxy.connects.length;
      expect(afterRest).toBeGreaterThanOrEqual(1);
      const r = await t.exec(REF, ["hello"]);
      expect(r.code).toBe(0);
      // The exec upgrade is a connection of its own, and it too went through the proxy.
      expect(proxy.connects.length).toBeGreaterThan(afterRest);
      const apiAddress = api.url.replace("https://", "");
      expect(proxy.connects.every((c) => c === apiAddress)).toBe(true);
      // And so did the log read.
      api.logs.set("hq-alice/net-0/lab", "via the proxy\n");
      const before = proxy.connects.length;
      const out = collect();
      await (
        await t.logs(REF, {}, out.stream)
      ).done;
      expect(out.text()).toBe("via the proxy\n");
      expect(proxy.connects.length).toBeGreaterThan(before);
    } finally {
      await proxy.close();
    }
  });

  it("is not used for a server NO_PROXY names", async () => {
    const proxy = await connectProxy();
    try {
      const t = via({ HTTPS_PROXY: proxy.url, NO_PROXY: "127.0.0.1" });
      expect((await t.exec(REF, ["hello"])).code).toBe(0);
      await t.status("hq", "nobody");
      expect(proxy.connects).toEqual([]);
    } finally {
      await proxy.close();
    }
  });

  it("gives way to the proxy-url the kubeconfig itself names", async () => {
    const proxy = await connectProxy();
    const other = await connectProxy();
    try {
      const file = kubeconfig();
      const config = JSON.parse(fs.readFileSync(file, "utf8"));
      config.clusters[0].cluster["proxy-url"] = proxy.url;
      fs.writeFileSync(file, JSON.stringify(config));
      const t = kubeTransport(kubeTargetOf(specOf(), { KUBECONFIG: file }), {
        env: { HTTPS_PROXY: other.url },
      });
      await t.status("hq", "nobody");
      expect(proxy.connects.length).toBeGreaterThanOrEqual(1);
      expect(other.connects).toEqual([]);
    } finally {
      await proxy.close();
      await other.close();
    }
  });

  it("a proxy that refuses the tunnel is an error that names what was addressed", async () => {
    const t = via({ HTTPS_PROXY: "http://127.0.0.1:1", NO_PROXY: "" });
    await expect(t.exec(REF, ["hello"])).rejects.toThrow(
      /kube exec hq-alice\/net-0 \(container lab\)/,
    );
  });
});

describe("which proxy a server is reached through", () => {
  const env = (e: Record<string, string>): NodeJS.ProcessEnv => e;
  it("is the one of the scheme, in either spelling of the name", () => {
    expect(
      proxyFromEnv(
        "https://k.example:6443",
        env({ HTTPS_PROXY: "http://p:1" }),
      ),
    ).toBe("http://p:1");
    expect(
      proxyFromEnv("https://k.example", env({ https_proxy: "http://p:2" })),
    ).toBe("http://p:2");
    expect(
      proxyFromEnv("http://k.example", env({ HTTPS_PROXY: "http://p:1" })),
    ).toBeUndefined();
    expect(
      proxyFromEnv("http://k.example", env({ HTTP_PROXY: "http://p:3" })),
    ).toBe("http://p:3");
    expect(proxyFromEnv("https://k.example", env({}))).toBeUndefined();
  });

  it.each([
    ["*", "https://k.example", true],
    ["k.example", "https://k.example", true],
    ["example", "https://k.example", true],
    [".example", "https://k.example", true],
    ["*.example", "https://k.example", true],
    ["notexample", "https://k.example", false],
    ["other.test, k.example", "https://k.example", true],
    ["k.example:8443", "https://k.example:6443", false],
    ["k.example:6443", "https://k.example:6443", true],
    ["10.0.0.0/8", "https://10.1.2.3:6443", true],
    ["10.0.0.0/8", "https://11.1.2.3:6443", false],
    ["10.0.0.0/8", "https://k.example", false],
    ["::1", "https://[::1]:6443", true],
    ["fd00::/8", "https://[fd12::1]", true],
    ["", "https://k.example", false],
  ])("NO_PROXY=%j for %s is %s", (list, server, bypassed) => {
    expect(
      proxyFromEnv(
        server,
        env({ HTTPS_PROXY: "http://p:1", NO_PROXY: list }),
      ) === undefined,
    ).toBe(bypassed);
  });
});
