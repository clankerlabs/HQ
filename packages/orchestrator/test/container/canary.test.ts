import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { spawnSync } from "node:child_process";
import * as path from "node:path";
import { parse as parseYaml } from "yaml";
import { readDevcontainer } from "../../src/devcontainer/read.ts";
import {
  provision,
  provisionScript,
  purge,
  sync,
  syncScript,
  teardown,
} from "../../src/container/single-container.ts";
import { podSyncScript, syncPod } from "../../src/container/pod-sync.ts";
import { provisionPod } from "../../src/container/pod-provision.ts";
import { purgePod, teardownPod } from "../../src/container/pod-teardown.ts";
import { selectPod } from "../../src/container/pod-select.ts";
import { crossCheck } from "../../src/validate/validate.ts";
import { containerPaths, podPaths } from "../../src/container/layout.ts";
import { traefikProbeScript } from "../../src/container/traefik-probe.ts";
import { traefikToken } from "../../src/schema/safe.ts";
import { loadSpec } from "../helpers/specs.ts";
import type { PodEntry } from "../helpers/pod-read.ts";
import {
  containerFake,
  podInputFor,
  podRecordFixture,
  type FakeOptions,
  type Fake,
  type PodFixtureOptions,
  FIXTURES,
} from "./helpers.ts";

/**
 * The CANARY: every free-text field of a representative member file is filled,
 * one field at a time, with a value that would run a command, close a quote or
 * start a new line in the shell script, the compose file or the Traefik rule
 * that field flows into. Every verb is then rendered over the fake host and
 * every script it would send is read back by a small shell lexer:
 *
 *   - the schema REFUSED the value (the preferred outcome: hostile input stops at
 *     the boundary, with a message that names the field), or
 *   - the canary text sits ONLY where the shell takes it literally (inside single
 *     quotes, or a quoted heredoc body) in every script, nested `sh -c '…'`
 *     payloads included, and every script passes `bash -n`.
 *
 * The member file is the attacker's: anyone who can push to the tracked branch of a
 * fleet repository writes it, and the scripts run as root on the host owner's host.
 */

/**
 * Two hostile texts. The SPACED one runs `touch /tmp/pwn` through a command
 * substitution, a backtick pair, a quote closer and a new line; most schema
 * patterns refuse it for its blanks alone, so the TIGHT one carries no blank
 * and no newline at all and runs the command `PWN` the same four ways.
 */
export const HOSTILE_SPACED =
  "x$(touch /tmp/pwn)`touch /tmp/pwn`';touch /tmp/pwn;'\"; touch /tmp/pwn; \"\ntouch /tmp/pwn\n";
export const HOSTILE_TIGHT = "x$(PWN)`PWN`';PWN;'\";PWN;\"";
const HOSTILE_TEXTS = [HOSTILE_SPACED, HOSTILE_TIGHT];

// ── the shell reader ────────────────────────────────────────────────────────

/** Drop the bodies of QUOTED heredocs (`<<'EOF'`): the shell takes them literally. */
function stripQuotedHeredocs(script: string): string {
  const out: string[] = [];
  const lines = script.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    out.push(line);
    const m =
      /<<-?\s*(?:'([A-Za-z_0-9]+)'|"([A-Za-z_0-9]+)"|\\([A-Za-z_0-9]+))/.exec(
        line,
      );
    if (!m) continue;
    const delim = (m[1] ?? m[2] ?? m[3])!;
    i += 1;
    while (i < lines.length && lines[i] !== delim) i += 1;
    if (i < lines.length) out.push(lines[i]!);
  }
  return out.join("\n");
}

/**
 * What the shell would EXECUTE or EXPAND in `script`: everything outside single
 * quotes, escaped characters and comments, plus the payload of every `sh -c '…'` /
 * `bash -c '…'` (read as a script of its own, recursively). Command substitutions
 * (`$( … )`, also inside double quotes) open a fresh quoting context, as the shell's
 * do.
 */
export function liveText(script: string, depth = 0): string[] {
  const src = stripQuotedHeredocs(script);
  const payloads: string[] = [];
  let out = "";
  let i = 0;

  /** A whole shell word starting at `i`, decoded (single quotes, escapes, double quotes). */
  const word = (): string => {
    let w = "";
    while (i < src.length && !/[\s;&|()<>]/.test(src[i]!)) {
      const c = src[i]!;
      if (c === "'") {
        i += 1;
        while (i < src.length && src[i] !== "'") w += src[i++];
        i += 1;
      } else if (c === "\\") {
        w += src[i + 1] ?? "";
        i += 2;
      } else if (c === '"') {
        i += 1;
        while (i < src.length && src[i] !== '"') {
          if (src[i] === "\\") i += 1;
          w += src[i++];
        }
        i += 1;
      } else w += src[i++];
    }
    return w;
  };

  /** Double-quoted text: inert except `$( … )` and backticks. */
  const dquote = (): void => {
    i += 1; // the opening quote
    while (i < src.length && src[i] !== '"') {
      const c = src[i]!;
      if (c === "\\") {
        out += "\0";
        i += 2;
      } else if (c === "$" && src[i + 1] === "(") {
        out += "$(";
        i += 2;
        sub(")");
        out += ")";
      } else {
        out += /[;&|\n]/.test(c) || c === "(" ? "\0" : c;
        i += 1;
      }
    }
    i += 1; // the closing quote
  };

  /** Command text, until `stop` (a `)` that closes a substitution) or the end. */
  const sub = (stop: string | undefined): void => {
    let depth = 0;
    while (i < src.length) {
      const c = src[i]!;
      if (stop && c === stop && depth === 0) {
        i += 1;
        return;
      }
      if (c === "(") depth += 1;
      if (c === ")" && depth > 0) depth -= 1;
      if (c === "\\") {
        out += "\0";
        i += 2;
      } else if (c === "'") {
        i += 1;
        while (i < src.length && src[i] !== "'") i += 1;
        i += 1;
        out += "\0";
      } else if (c === '"') {
        dquote();
        out += "\0";
      } else if (c === "$" && src[i + 1] === "(") {
        out += "$(";
        i += 2;
        sub(")");
        out += ")";
      } else if (c === "#" && /(^|\s)$/.test(out)) {
        while (i < src.length && src[i] !== "\n") i += 1;
        out += "\n";
      } else {
        out += c;
        i += 1;
        if (/\b(?:ba)?sh -c\s+$/.test(out) && /['"]/.test(src[i] ?? "")) {
          const w = word();
          payloads.push(w);
          out += "\0";
        }
      }
    }
  };

  sub(undefined);
  const live = [out];
  if (depth < 4) for (const p of payloads) live.push(...liveText(p, depth + 1));
  return live;
}

/**
 * What a shell would RUN of the canary: a command substitution, a backtick pair or
 * a command in command position (after `;`, `&`, `|`, a newline or the start of the
 * text). The canary text sitting in an argument, a message or an escaped `\$(` is
 * inert and is not reported.
 */
const CMD = "(?:touch /tmp/pwn|PWN\\b)";
const RUNS = new RegExp(
  [`\\$\\(\\s*${CMD}`, `\`\\s*${CMD}`, `(?:^|[;&|(\\n])\\s*${CMD}`].join("|"),
);

export function canaryOutsideQuotes(script: string): string | undefined {
  for (const l of liveText(script)) if (RUNS.test(l)) return l;
  return undefined;
}

// ── the member file ─────────────────────────────────────────────────────────

type Json = Record<string, unknown>;

/** A representative member: every section a member file has, valid, with the grants it needs. */
function baseMember(): Json {
  return {
    image: "ghcr.io/acme/web:factory",
    forwardPorts: [3000, 8081, 9000],
    portsAttributes: {
      "3000": { label: "web" },
      "8081": { label: "expo" },
      "9000": { label: "store" },
    },
    workspaceFolder: "/home/developer/web",
    containerEnv: { APP_MODE: "dev" },
    onCreateCommand: "echo created",
    postCreateCommand: {
      install: "pnpm install",
      migrate: ["pnpm", "run", "m"],
    },
    updateContentCommand: "echo updated",
    customizations: {
      orchestrator: {
        repo: { name: "web", defaultBranch: "main" },
        hostnames: {
          default: "dev-{user}.{zone}",
          port: "{port}-dev-{user}.{zone}",
        },
        ports: {
          web: {
            public: true,
            default: true,
            health: "/healthz",
            auth: "none",
          },
          expo: {
            public: true,
            auth: "none",
            paths: { prefixes: ["/_expo"], regexps: ["\\.(bundle|map)$"] },
            build: { sources: ["src/**"], output: "dist/*.map" },
          },
          store: { public: true, auth: "none" },
        },
        procfile: "Procfile.dev",
        services: {
          primary: "web",
          tmuxSession: "dev",
          postgres: {
            databases: ["app_dev"],
            exports: { DATABASE_URL: "app_dev" },
          },
          redis: { exports: { url: "REDIS_URL" } },
          s3: {
            buckets: ["uploads"],
            public: "store",
            exports: { endpoint: "S3_ENDPOINT" },
          },
        },
        env: {
          file: ".env.local",
          templated: { PUBLIC_URL: "https://{hostname}" },
          secrets: ["APP_SECRET"],
          optionalSecrets: ["STRIPE_KEY"],
          computed: [
            { script: "scripts/resolve.sh", exports: ["SANDBOX_TEMPLATE"] },
          ],
          git: { userName: "Dev Eloper", userEmail: "dev@example.test" },
        },
        lifecycle: { bestEffort: ["migrate"] },
        agents: {
          claude: { mcp: ["expo"] },
          http: [
            {
              name: "tools",
              url: "https://tools.example.test/mcp/",
              bearer: "STRIPE_KEY",
              repositoryHeader: "x-repository",
            },
          ],
          plugins: ["expo@official"],
        },
        coordination: { actorLabel: "dev-{user}" },
        sync: { branch: "main", autoSyncSeconds: 300, restart: ["web"] },
        hooks: { env: ["FACTORY_BROKER_SECRET"] },
        egress: {
          proxy: {
            enabled: true,
            allow: ["github.com", "*.example.test"],
            secrets: [
              {
                name: "APP_SECRET",
                hosts: ["api.example.test"],
                headers: ["Authorization"],
                require: false,
              },
            ],
          },
        },
      },
    },
  };
}

/** What the fleet entry grants the base member (the host owner's `allow` block). */
export const BASE_ALLOW = {
  computed: true,
  secrets: ["APP_SECRET", "STRIPE_KEY"],
  egressSecrets: { APP_SECRET: ["api.example.test"] },
};

function setPath(root: Json, path: (string | number)[], value: unknown): void {
  let node: unknown = root;
  for (let i = 0; i < path.length - 1; i++) {
    const at = node as Record<string | number, unknown>;
    at[path[i]!] ??= typeof path[i + 1] === "number" ? [] : {};
    node = at[path[i]!];
  }
  (node as Record<string | number, unknown>)[path[path.length - 1]!] = value;
}

interface Field {
  /** Where in the file (devcontainer.json terms). */
  path: (string | number)[];
  /** Wrap the hostile text so a prefix check alone cannot excuse it. */
  wrap?: (h: string) => string;
  /** Change the member first, so the field is the one that is used (a default only applies when nothing overrides it). */
  prep?: (m: Json) => void;
}

const R = (...p: (string | number)[]) => [
  "customizations",
  "orchestrator",
  ...p,
];
const FIELDS: Field[] = [
  { path: ["image"], wrap: (h) => `ghcr.io/acme/${h}` },
  { path: ["image"] },
  { path: ["workspaceFolder"], wrap: (h) => `/home/developer/${h}` },
  { path: ["containerEnv", "APP_MODE"] },
  { path: ["onCreateCommand"] },
  { path: ["postCreateCommand", "install"] },
  { path: ["postCreateCommand", "migrate", 0] },
  { path: ["updateContentCommand"] },
  { path: R("repo", "name") },
  {
    path: R("repo", "defaultBranch"),
    prep: (m) => {
      delete ((m.customizations as Json).orchestrator as Json).sync;
    },
  },
  { path: R("repo", "url"), wrap: (h) => `https://github.com/acme/${h}` },
  { path: R("image", "base"), wrap: (h) => `ghcr.io/acme/${h}` },
  { path: R("image", "pull", "tokenFrom"), wrap: (h) => `secret:${h}` },
  { path: R("hostnames", "default"), wrap: (h) => `dev-${h}.{zone}` },
  { path: R("hostnames", "port") },
  { path: R("hostnames", "zone") },
  { path: R("ports", "web", "health"), wrap: (h) => `/${h}` },
  { path: R("ports", "expo", "paths", "prefixes", 0), wrap: (h) => `/${h}` },
  { path: R("ports", "expo", "paths", "regexps", 0) },
  {
    path: R("ports", "expo", "paths", "regexps", 0),
    wrap: (h) => `a\`) || Host(\`${h}`,
  },
  { path: R("ports", "expo", "build", "sources", 0) },
  { path: R("ports", "expo", "build", "output") },
  { path: R("procfile") },
  { path: R("services", "primary") },
  { path: R("services", "tmuxSession") },
  { path: R("services", "postgres", "databases", 0) },
  { path: R("services", "redis", "exports", "url") },
  { path: R("services", "s3", "buckets", 0) },
  { path: R("services", "s3", "public") },
  { path: R("env", "file") },
  { path: R("env", "templated", "PUBLIC_URL") },
  { path: R("env", "secrets", 0) },
  { path: R("env", "optionalSecrets", 0) },
  { path: R("env", "computed", 0, "script") },
  { path: R("env", "computed", 0, "exports", 0) },
  { path: R("env", "git", "userName") },
  { path: R("env", "git", "userEmail") },
  { path: R("lifecycle", "bestEffort", 0) },
  { path: R("agents", "claude", "mcp", 0) },
  { path: R("agents", "http", 0, "name") },
  {
    path: R("agents", "http", 0, "url"),
    wrap: (h) => `https://tools.example.test/${h}`,
  },
  { path: R("agents", "http", 0, "bearer") },
  { path: R("agents", "http", 0, "repositoryHeader") },
  { path: R("agents", "plugins", 0) },
  { path: R("coordination", "actorLabel") },
  { path: R("sync", "branch") },
  { path: R("sync", "restart", 0) },
  { path: R("hooks", "env", 0) },
  { path: R("egress", "proxy", "allow", 0) },
  { path: R("egress", "proxy", "secrets", 0, "name") },
  { path: R("egress", "proxy", "secrets", 0, "hosts", 0) },
  { path: R("egress", "proxy", "secrets", 0, "headers", 0) },
  { path: R("egress", "proxy", "subnet") },
  { path: R("egress", "proxy", "image") },
];

// ── running every verb ──────────────────────────────────────────────────────

function entriesFor(member: Json): PodEntry[] {
  return [
    {
      slug: "acme/web",
      text: JSON.stringify(member),
      ref: "main",
      sha: "1".repeat(40),
      allow: BASE_ALLOW,
    },
    { slug: "acme/notes", ref: "main", sha: "3".repeat(40) },
  ];
}

/** Why each verb stopped part-way, when it did (the control member must stop nowhere). */
const STOPS: string[] = [];

async function quietly(p: Promise<unknown>): Promise<void> {
  try {
    await p;
  } catch (e) {
    // a verb may stop part-way on the fake host; the scripts it sent are what is read
    STOPS.push(String(e).slice(0, 300));
  }
}

/** Every script every verb sent for `member`; `undefined` when the schema refused the file. */
async function renderAll(member: Json): Promise<string[] | undefined> {
  const o: PodFixtureOptions = {
    entries: entriesFor(member),
    pod: { default: "acme/web" },
  };
  const scripts: string[] = [];
  const probe: Fake = await containerFake();
  try {
    podInputFor(probe, o);
  } catch {
    return undefined;
  }
  // The host's state for the verbs that act on an existing pod: what a provision of
  // this very file leaves there.
  const record = await podRecordFixture(o);
  const github: FakeOptions["github"] = {
    "acme/web": {
      branches: { main: "1".repeat(40) },
      shas: ["1".repeat(40)],
      files: {
        "scripts/resolve.sh": "#!/usr/bin/env bash\necho TEMPLATE=x\n",
      },
    },
  };
  for (const [name, run] of [
    ["provision", (f: Fake) => provisionPod(podInputFor(f, o), f.deps)],
    ["sync", (f: Fake) => syncPod(podInputFor(f, o), f.deps)],
    [
      "select",
      (f: Fake) =>
        selectPod(podInputFor(f, { ...o, entry: "acme/web" }), f.deps),
    ],
    ["teardown", (f: Fake) => teardownPod(podInputFor(f, o), f.deps)],
    ["purge", (f: Fake) => purgePod(podInputFor(f, o), f.deps)],
  ] as const) {
    const f = await containerFake(
      name === "provision"
        ? { github, frontDoor: 2201 }
        : { github, hostRecord: record, frontDoor: 2201 },
    );
    await quietly(run(f));
    scripts.push(...f.sshScripts.map((s) => s.script));
  }
  return scripts;
}

/** The same member as a lone container (no fleet): the single-container verbs. */
async function renderSingle(base: Json): Promise<string[] | undefined> {
  // A lone container has no pod, so no egress proxy (the engine refuses it).
  const member = structuredClone(base);
  const r = (member.customizations as Json).orchestrator as Json;
  delete r.egress;
  const read = readDevcontainer(JSON.stringify(member), {
    label: "canary",
    hostRef: "./hosts/acme-hel1.yml",
    access: { github: { org: "acme" }, ssh: { keySource: "github-keys" } },
    repo: { url: "https://github.com/acme/web" },
  });
  if (!read.ok) return undefined;
  const scripts: string[] = [];
  for (const run of [provision, sync, teardown, purge]) {
    const f = await containerFake();
    const cc = crossCheck(read.manifest, f.input.spec);
    if (cc.errors.length) return undefined;
    await quietly(
      run({ ...f.input, manifest: read.manifest, zone: cc.zone }, f.deps),
    );
    scripts.push(...f.sshScripts.map((s) => s.script));
  }
  return scripts;
}

function bashParses(script: string): string | undefined {
  const r = spawnSync("bash", ["-n"], { input: script, encoding: "utf8" });
  return r.status === 0 ? undefined : r.stderr;
}

/**
 * The Traefik rules a script writes. A rule is `Host(...)` alone, `Host(...) &&
 * PathPrefix(...)`, or `Host(...) && (Path…(…) || Path…(…))`, every argument one
 * backtick-quoted token with no backtick inside: anything else means a member
 * closed a quote and wrote a rule of its own.
 */
const TOKEN = "(?:PathPrefix|PathRegexp)\\(`[^`\\n]*`\\)";
const BT = "`";
const RULE_OK = new RegExp(
  "^Host\\(" +
    BT +
    "[A-Za-z0-9.{}-]+" +
    BT +
    "\\)(?: && (?:" +
    TOKEN +
    "|\\(" +
    TOKEN +
    "(?: \\|\\| " +
    TOKEN +
    ")*\\)))?$",
);

export function badRules(script: string): string[] {
  const bad: string[] = [];
  for (const m of script.matchAll(/^\s+rule: (.*)$/gm)) {
    let rule: unknown;
    try {
      rule = parseYaml(`rule: ${m[1]}`).rule;
    } catch {
      bad.push(`unparseable rule line: ${m[1]}`);
      continue;
    }
    if (typeof rule !== "string" || !RULE_OK.test(rule))
      bad.push(`rule is not a Host/Path grammar: ${JSON.stringify(rule)}`);
  }
  return bad;
}

function judge(scripts: string[]): string[] {
  const bad: string[] = [];
  for (const s of scripts) {
    bad.push(...badRules(s));
    const live = canaryOutsideQuotes(s);
    if (live !== undefined) {
      const at = Math.max(0, live.search(RUNS));
      bad.push(
        `canary outside quotes: …${JSON.stringify(live.slice(Math.max(0, at - 60), at + 30))}`,
      );
    }
    const parse = bashParses(s);
    if (parse !== undefined)
      bad.push(`bash -n failed: ${parse.trim().slice(0, 200)}`);
  }
  return bad;
}

// ── the tests ───────────────────────────────────────────────────────────────

describe("the canary: hostile text in a member file never reaches a shell, a compose file or a route as code", () => {
  it("the reader itself is sound: single-quoted and heredoc text is literal, double-quoted and bare text is not", () => {
    assert.equal(canaryOutsideQuotes(`echo '/tmp/pwn'`), undefined);
    assert.equal(canaryOutsideQuotes(`echo 'a'\\''/tmp/pwn'`), undefined);
    assert.equal(
      canaryOutsideQuotes(`cat > f <<'EOF'\n$(touch /tmp/pwn)\nEOF\n`),
      undefined,
    );
    assert.notEqual(canaryOutsideQuotes(`echo "$(touch /tmp/pwn)"`), undefined);
    assert.notEqual(canaryOutsideQuotes(`echo hi; touch /tmp/pwn`), undefined);
    assert.notEqual(
      canaryOutsideQuotes(`echo hi\ntouch /tmp/pwn\n`),
      undefined,
    );
    assert.equal(canaryOutsideQuotes(`echo "\\$(touch /tmp/pwn)"`), undefined);
    assert.notEqual(canaryOutsideQuotes(`echo "x"; touch /tmp/pwn`), undefined);
    assert.equal(canaryOutsideQuotes(`echo "a; touch /tmp/pwn"`), undefined);
    assert.equal(canaryOutsideQuotes(`# it's /tmp/pwn\necho ok`), undefined);
    // a nested script is read as a script of its own
    assert.notEqual(
      canaryOutsideQuotes(`docker exec c sh -c 'echo $(touch /tmp/pwn)'`),
      undefined,
    );
    assert.equal(
      canaryOutsideQuotes(`docker exec c sh -c 'echo '\\''/tmp/pwn'\\'''`),
      undefined,
    );
  });

  it("the control member provisions, so a refusal below is the boundary working and not a broken fixture", async () => {
    STOPS.length = 0;
    const pod = await renderAll(baseMember());
    assert.deepEqual(STOPS, []);
    assert.notEqual(pod, undefined);
    assert.ok(pod!.length > 5);
    assert.deepEqual(judge(pod!), []);
    // the grammar check sees the control's rules (it is not vacuous)
    assert.ok(pod!.flatMap((x) => [...x.matchAll(/^\s+rule: /gm)]).length >= 3);
    assert.notDeepEqual(
      badRules(
        "    rule: Host(`a`) && (PathPrefix(`/x`) || PathRegexp(`a`) || Host(`b`))\n",
      ),
      [],
    );
    const single = await renderSingle(baseMember());
    assert.deepEqual(STOPS, []);
    assert.notEqual(single, undefined);
    assert.ok(single!.length >= 3);
    assert.deepEqual(judge(single!), []);
  });

  for (const [name, field, hostile] of FIELDS.flatMap((f, i) =>
    HOSTILE_TEXTS.map(
      (h, k) =>
        [
          `${i} ${f.path.join(".")}${f.wrap ? " (wrapped)" : ""} [${k === 0 ? "spaced" : "tight"}]`,
          f,
          h,
        ] as const,
    ),
  ))
    it(`${name}: refused at the boundary, or inert in every script of every verb`, async () => {
      const member = baseMember();
      field.prep?.(member);
      setPath(member, field.path, (field.wrap ?? ((h) => h))(hostile));
      const pod = await renderAll(member);
      const single = await renderSingle(member);
      const problems = [
        ...(pod ? judge(pod) : []).map((p) => `pod: ${p}`),
        ...(single ? judge(single) : []).map((p) => `single: ${p}`),
      ];
      assert.deepEqual(problems, []);
    });
});

describe("the generators quote on their own: a hostile value handed to them directly (the schema bypassed) is still inert", () => {
  const spec = loadSpec(path.join(FIXTURES, "hosts", "acme-hel1.yml"));

  for (const h of [HOSTILE_SPACED, HOSTILE_TIGHT])
    it("sync, pod sync, provision and probe scripts: branch, project, service, repo user, URL and hostname", () => {
      const cp = containerPaths(spec, "dev-alice");
      const pp = podPaths(spec, "dev-alice");
      const scripts = [
        syncScript({
          paths: cp,
          project: h,
          repoUser: h,
          branch: h,
          hooksEnv: [],
        }),
        podSyncScript({
          paths: pp,
          project: h,
          members: [
            {
              service: h,
              container: h,
              repoUser: h,
              branch: h,
              hooksEnv: [],
            },
          ],
        }),
        provisionScript({
          paths: cp,
          project: h,
          files: {
            compose: "x",
            routes: "x",
            manifest: "x",
            envFile: "x",
            composeEnv: "x",
            record: "x",
          },
          repoUrl: h,
        }),
        traefikProbeScript(`dev-alice.${h}`, "/healthz"),
      ];
      assert.deepEqual(judge(scripts), []);
    });

  for (const h of [HOSTILE_SPACED, HOSTILE_TIGHT])
    it("a hooks.env name that is not a variable name stops the script from being written", () => {
      assert.throws(
        () =>
          syncScript({
            paths: containerPaths(spec, "dev-alice"),
            project: "dev-alice",
            repoUser: "developer",
            branch: "main",
            hooksEnv: [h],
          }),
        { message: /not an environment variable name/ },
      );
    });

  for (const h of [HOSTILE_SPACED, HOSTILE_TIGHT])
    it("a health path that is not a URL path never reaches a probe script", () => {
      assert.throws(
        () => traefikProbeScript("dev-alice.acme.example", `/${h}`),
        { message: /not a URL path/ },
      );
    });

  it("a Traefik rule argument with a backtick or a control character is refused at the one quoting function", () => {
    assert.throws(() => traefikToken("a`) || Host(`b"), {
      message: /backtick/,
    });
    assert.throws(() => traefikToken("a\nb"), { message: /control/ });
    assert.equal(traefikToken("/_expo"), "`/_expo`");
  });
});
