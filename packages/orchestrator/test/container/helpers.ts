import { createHash, generateKeyPairSync } from "node:crypto";
import { answerSignedImages } from "../helpers/signed-images.js";
import * as path from "node:path";
import type { StackHandle } from "../../src/host/engine.js";
import type { SshTarget } from "../../src/transport/ssh.js";
import type { ContainerDeps } from "../../src/container/deps.js";
import { podInputFromRead } from "../../src/container/input.js";
import {
  isPodInput,
  podRecord,
  type ContainerInput,
  type PodInput,
  type PodRecord,
} from "../../src/container/lifecycle.js";
import {
  memberFile,
  podRead,
  type PodEntry,
  type PodReadOptions,
} from "../helpers/pod-read.js";
import { RUNTIME_PROBE } from "../../src/container/verify.js";
import { crossCheck } from "../../src/validate.js";
import { fakeFetch, type Call, type Route } from "../helpers/fake-fetch.js";
import { fakeSecretStore } from "../helpers/fake-store.js";
import { fakeGithub, type FakeRepo } from "../helpers/fake-github.js";
import { loadSpec, REPO_ROOT, TEST_SECRETS } from "../helpers/specs.js";
import {
  containerConfig,
  type ContainerFixture,
} from "../helpers/container-config.js";

/**
 * Everything a container verb touches, faked: the host stack (outputs
 * only), the secrets provider (the orchestrator store via a fake binary, or the
 * FACTORY_SECRETS map), SSH (scripts are RECORDED and answered by content),
 * HTTP (Tailscale, GitHub, Cloudflare, Upstash, the public probe), the
 * runner-side computed script, sleep and the clock.
 */
export const FIXTURES = path.join(__dirname, "..", "fixtures", "container");

/** The secrets every container test host can resolve. */
const APP_PEM = generateKeyPairSync("rsa", {
  modulusLength: 2048,
}).privateKey.export({ type: "pkcs1", format: "pem" }) as string;

const ORG_INSTALLATION_TOKEN = "gh-org-read-LEAK-CANARY";

export const CONTAINER_SECRETS: Record<string, string> = {
  ...TEST_SECRETS,
  gatewayAppPrivateKey: APP_PEM,
  APP_SECRET: "app-secret-LEAK-CANARY",
  STRIPE_KEY: "sk_test_LEAK-CANARY",
  // An `existing` Redis's pair (lifecycle.test.ts swaps the fixture host's
  // create-form entry for the existing form and expects these).
  REDIS_URL: "https://existing-shared.upstash.io/",
  REDIS_TOKEN: "upstash-rest-EXISTING-LEAK-CANARY",
};

export interface TailnetDeviceFixture {
  id: string;
  name: string;
  /** The machine's own hostname, as the API reports it (a `-N` duplicate keeps the name it asked for). */
  hostname?: string;
  online?: boolean;
  lastSeen?: string;
}

interface CfRecordFixture {
  id: string;
  name: string;
  type: string;
  content: string;
  proxied?: boolean;
  comment?: string | null;
}

export interface FakeOptions {
  manifest?: ContainerFixture;
  user?: string;
  /** Answers for the remote probes; the default is a healthy host. */
  traefikCode?: string;
  tailscale?: { hostname: string; online: boolean; ip: string; sshd: boolean };
  runtimes?: Record<string, unknown>;
  /** Public probe status sequence (last repeats). */
  publicStatuses?: number[];
  devices?: TailnetDeviceFixture[];
  /** Cloudflare records by name. */
  records?: Record<string, CfRecordFixture[]>;
  /** Simulate the container taking the requested name after a state wipe. */
  rejoinAsRequestedHostname?: boolean;
  /** Simulate a successful remote re-join whose API registration is not visible. */
  rejoinRegistrationVisible?: boolean;
  /** Number of post-rejoin device-list calls before the registration appears. */
  rejoinRegistrationVisibleAfter?: number;
  /** Tailscale DELETE responses by device ID. */
  deleteDeviceStatuses?: Record<string, number>;
  orgMemberStatus?: number;
  /** `GET /orgs/{org}/memberships/{login}` answers, by login (offboarding's admin check). */
  orgMemberships?: Record<
    string,
    { status?: number; role?: string; state?: string }
  >;
  outputs?: Record<string, unknown>;
  env?: NodeJS.ProcessEnv;
  extraRoutes?: Route[];
  /** Fleet mode: the GitHub repos the fleet reader may fetch (branch → sha, files at the sha). */
  github?: Record<string, FakeRepo>;
  /** What `fleet sync`'s discovery script finds on the host: one JSON line per container. */
  hostContainers?: object[];
  /** What `cat …/manifest.json` answers, by project (a departed repo's teardown reads it). */
  hostManifests?: Record<string, object>;
  /** POD: the record the host already holds under the pod's name (v1 or v2), read back before a provision. */
  hostRecord?: object | undefined;
  /** POD, by project: the record each pod's read-back answers (a fleet sync converges several pods through one fake); `hostRecord` when absent, then the matching `hostContainers` entry. */
  hostRecords?: Record<string, object> | undefined;
  /** POD: `SRH_TOKEN` of each member's on-host `redis.env`, by service. */
  hostRedisTokens?: Record<string, string>;
  /** POD: `ROOT_SECRET_ACCESS_KEY` of each member's on-host `s3.env`, by service. */
  hostS3Secrets?: Record<string, string>;
  /** POD: the `env.minted` values each member's on-host env file holds, by service then name. */
  hostMinted?: Record<string, Record<string, string>>;
  /** POD: the egress proxy's management key the host's `_egress/management.env` holds (read back, reused). */
  hostEgressKey?: string;
  /** The pod's slot in the host's ledger of proxy networks (`pod-egress-slot=`); the first one unless a test says otherwise. */
  hostEgressSlot?: number | "full" | "locked";
  /** How many OTHER pods hold a record on the host (`pod-count=`); none unless a test says so. */
  hostPodCount?: number;
  /** Free GiB the host reports under the pods' volumes (`disk-free-gib=`); 500 unless a test says so. */
  hostDiskFreeGib?: number;
  /** Volume sizes the host's disk read answers, in KiB by volume name. */
  hostVolumes?: Record<string, number>;
  /** POD: the selection the provision script reports it stamped on the host (`pod-selected=`); default: nothing (the plan's answer stands). */
  hostSelected?: string;
  /** POD, unattended: what the provision script reports it left running (`pod-stale=`, e.g. `web:files net:image`); default: nothing. */
  hostStale?: string;
  /** POD: members created against an OLD net id (the namespace check finds them stray; the heal fixes them). */
  stray?: string[];
  /** POD: containers whose mode names the current net id but whose LIVE namespace differs (net restarted in place). */
  strayNs?: string[];
  /** `GET /orgs/{org}` status (the org visibility probe); default 200. */
  orgStatus?: number;
  /** The same, by org. */
  orgStatuses?: Record<string, number>;
  /** `GET /orgs/{org}/members/{login}` answers by `org/login` or by login; `orgMemberStatus` otherwise. */
  orgMemberStatuses?: Record<string, number>;
  /** POD: the `:22` REDIRECT port the front-door probe reports (default 2202); `""` = no chain. */
  frontDoor?: number | "";
  /** POD: `factory-pod-select`'s exit code and output, as the select script relays them. */
  selectRc?: number;
  selectOutput?: string;
  /**
   * Runs BEFORE the fake's own answers for every ssh script (`n` = how many scripts came before):
   * a string is the script's output, `undefined` falls through. A test uses it to change the host
   * between two calls (a teardown that ran meanwhile, a record that moved) and to answer a guard.
   */
  sshHook?: (script: string, n: number) => string | undefined;
  /** POD: projects whose record is GONE (a teardown or purge ran): the read-back answers no record for them. */
  goneProjects?: string[];
  /** POD: what the other-pods claim read answers, one `project:hostname:deviceId` per entry (`pod-claim=`). */
  hostClaims?: string[];
}

export interface Fake {
  deps: ContainerDeps;
  input: ContainerInput;
  sshScripts: { target: SshTarget; script: string }[];
  calls: Call[];
  logs: string[];
  computedRuns: { script: string; cwd: string }[];
  sleeps: number[];
}

export async function loadInput(
  fixture: ContainerFixture,
  user: string,
): Promise<ContainerInput> {
  const manifest = containerConfig(fixture);
  const hostId = fixture === "minimal" ? "acme-direct" : "acme-hel1";
  const spec = loadSpec(path.join(FIXTURES, "hosts", `${hostId}.yml`));
  const result = crossCheck(manifest, spec);
  if (result.errors.length)
    throw new Error(
      `fixture ${fixture} did not validate: ${result.errors.join("; ")}`,
    );
  return {
    manifest,
    manifestPath: path.join(
      __dirname,
      "..",
      "fixtures",
      "devcontainer",
      fixture === "minimal" ? "minimal.json" : "storefront.json",
    ),
    spec,
    zone: result.zone,
    user,
  };
}

export async function containerFake(opts: FakeOptions = {}): Promise<Fake> {
  const user = opts.user ?? "alice";
  const input = await loadInput(opts.manifest ?? "engineer", user);
  const tsHost =
    input.manifest.access.tailscale?.hostname.replace("{user}", user) ??
    `${user}-${input.manifest.repo.name}`;
  const ts = opts.tailscale ?? {
    hostname: tsHost,
    online: true,
    ip: "100.64.0.5",
    sshd: true,
  };
  const runtimes = opts.runtimes ?? { runc: {}, "sysbox-runc": {} };
  const traefikCode = opts.traefikCode ?? "200";

  const sshScripts: Fake["sshScripts"] = [];
  const logs: string[] = [];
  const computedRuns: Fake["computedRuns"] = [];
  const sleeps: number[] = [];

  const devices: TailnetDeviceFixture[] = structuredClone(opts.devices ?? []);
  const records: Record<string, CfRecordFixture[]> = structuredClone(
    opts.records ?? {},
  );
  const publicStatuses = [...(opts.publicStatuses ?? [200])];
  let rejoinCompleted = false;
  let registrationChecks = 0;
  let registrationAdded = false;
  let stray = new Set(opts.stray ?? []);
  let strayNs = new Set(opts.strayNs ?? []);

  const gh = opts.github ? fakeGithub(opts.github) : undefined;
  const routes: Route[] = [
    ...(opts.extraRoutes ?? []),
    // GitHub, for fleet reads and fetched computed scripts — the fake-github
    // helper's rules, answered through the engine's one fetch seam.
    async (c) => {
      if (!gh || !c.url.startsWith("https://api.github.com/repos/"))
        return undefined;
      if (!/\/(commits|contents)\//.test(c.url)) return undefined;
      try {
        return {
          status: 200,
          body: await gh.fetchText(c.url, c.headers ?? {}),
        };
      } catch {
        return { status: 404, body: { message: "Not Found" } };
      }
    },
    (c) =>
      c.url.endsWith("/oauth/token")
        ? { body: { access_token: "ts-bearer" } }
        : undefined,
    (c) =>
      c.url.endsWith("/tailnet/-/keys")
        ? { body: { key: "tskey-auth-MINTED" } }
        : undefined,
    (c) =>
      c.url.endsWith("/tailnet/-/devices")
        ? (() => {
            if (
              rejoinCompleted &&
              !registrationAdded &&
              opts.rejoinRegistrationVisible !== false
            ) {
              registrationChecks++;
              const visibleAfter = opts.rejoinRegistrationVisibleAfter ?? 1;
              if (registrationChecks >= visibleAfter) {
                devices.push({
                  id: "rejoined",
                  name: `${tsHost}.tail.ts.net`,
                  online: true,
                });
                registrationAdded = true;
              }
            }
            return {
              body: { devices: devices.map((d) => ({ ...d, name: d.name })) },
            };
          })()
        : undefined,
    (c) => {
      const m = /\/api\/v2\/device\/([^/]+)$/.exec(c.url);
      if (!m || c.method !== "DELETE") return undefined;
      const i = devices.findIndex((d) => d.id === decodeURIComponent(m[1]!));
      if (i === -1) return { status: 404, body: {} };
      const status = opts.deleteDeviceStatuses?.[devices[i]!.id];
      if (status !== undefined) return { status, body: {} };
      devices.splice(i, 1);
      return { body: {} };
    },
    (c) => {
      if (/api\.github\.com\/orgs\/[^/]+\/installation$/.test(c.url))
        return { body: { id: 7 } };
      if (c.url === "https://api.github.com/app/installations/7/access_tokens")
        return { body: { token: ORG_INSTALLATION_TOKEN } };
      return undefined;
    },
    (c) => {
      const m = /api\.github\.com\/orgs\/([^/]+)\/members\/([^/?]+)$/.exec(
        c.url,
      );
      if (!m) return undefined;
      return {
        status:
          opts.orgMemberStatuses?.[`${m[1]}/${m[2]}`] ??
          opts.orgMemberStatuses?.[m[2]!] ??
          opts.orgMemberStatus ??
          204,
        body: "",
      };
    },
    (c) => {
      const m = /api\.github\.com\/orgs\/([^/?]+)$/.exec(c.url);
      if (!m || c.method === "DELETE") return undefined;
      return {
        status: opts.orgStatuses?.[m[1]!] ?? opts.orgStatus ?? 200,
        body: { login: m[1] },
      };
    },
    (c) => {
      const m = /api\.github\.com\/orgs\/[^/]+\/memberships\/([^/?]+)/.exec(
        c.url,
      );
      if (!m) return undefined;
      const a = opts.orgMemberships?.[m[1]!];
      if (!a) return { status: 404, body: { message: "Not Found" } };
      return {
        status: a.status ?? 200,
        body: { role: a.role ?? "member", state: a.state ?? "active" },
      };
    },
    (c) =>
      /\/zones\?name=/.test(c.url)
        ? {
            body: {
              success: true,
              result: [{ id: "zone-1", name: input.zone }],
            },
          }
        : undefined,
    (c) => {
      const m = /\/zones\/zone-1\/dns_records\?name=([^&]+)$/.exec(c.url);
      if (!m || c.method !== "GET") return undefined;
      return {
        body: {
          success: true,
          result: records[decodeURIComponent(m[1]!)] ?? [],
        },
      };
    },
    (c) => {
      if (!/\/zones\/zone-1\/dns_records(\/[^/]+)?$/.test(c.url))
        return undefined;
      if (c.method === "POST") {
        const b = JSON.parse(c.body!) as CfRecordFixture;
        (records[b.name] ??= []).push({ ...b, id: `new-${b.name}` });
        return { body: { success: true, result: { id: `new-${b.name}` } } };
      }
      if (c.method === "PUT") {
        const b = JSON.parse(c.body!) as CfRecordFixture;
        const id = c.url.split("/").pop()!;
        const list = records[b.name] ?? [];
        const i = list.findIndex((r) => r.id === id);
        if (i !== -1) list[i] = { ...list[i]!, ...b, id };
        return { body: { success: true, result: { id } } };
      }
      if (c.method === "DELETE") {
        const id = c.url.split("/").pop()!;
        for (const name of Object.keys(records))
          records[name] = records[name]!.filter((r) => r.id !== id);
        return { body: { success: true, result: { id } } };
      }
      return undefined;
    },
    (c) =>
      c.url === "https://api.upstash.com/v2/redis/databases"
        ? {
            body: [
              {
                database_id: "db-1",
                database_name: "acme-dev-acme-redis",
                endpoint: "acme-redis.upstash.io",
                rest_token: "upstash-rest-LEAK-CANARY",
              },
            ],
          }
        : undefined,
    (c) => {
      // The public probe: `health` when declared, `/` otherwise.
      if (!/^https:\/\/[^/]+\/(api\/health\/ready|healthz)?$/.test(c.url))
        return undefined;
      const status =
        publicStatuses.length > 1
          ? publicStatuses.shift()!
          : publicStatuses[0]!;
      return { status, body: status < 400 ? "ok" : "no" };
    },
  ];
  const ff = fakeFetch(routes);

  const outputs = opts.outputs ?? {
    serverIp: "203.0.113.10",
    tunnelId: "tid-1",
    tailscaleHostname: input.spec.id,
    hostSpec: {},
  };
  const handle: StackHandle = {
    preview: async () => ({ steps: [], summary: {} }),
    up: async () => outputs,
    destroy: async () => ({ steps: [] }),
    outputs: async () => outputs,
    hostConfig: async () => input.spec.id,
    export: async () => ({ resources: [] }),
  };

  const env: NodeJS.ProcessEnv = {
    REPLICATOR_STATE_TOKEN: "state-x",
    FACTORY_SECRETS: JSON.stringify(CONTAINER_SECRETS),
    GITHUB_REPOSITORY: "acme/widgets",
    GITHUB_SERVER_URL: "https://github.com",
    ...(opts.env ?? {}),
  };

  const deps: ContainerDeps = {
    env,
    // Deterministic, and a LEAK CANARY: it must appear in the two 0600 files
    // and nowhere else (never in the compose YAML, never in a log line).
    mintToken: () => "redis-rest-LEAK-CANARY-token",
    infraRun: fakeSecretStore({ ...CONTAINER_SECRETS }).run,
    fetch: ff.fetch,
    ssh: {
      run: async (target, script) => {
        const n = sshScripts.length;
        sshScripts.push({ target, script });
        const hooked = opts.sshHook?.(script, n);
        if (hooked !== undefined) return hooked;
        const signed = answerSignedImages(script);
        if (signed !== undefined) return signed;
        if (script === RUNTIME_PROBE) return `${JSON.stringify(runtimes)}\n`;
        if (
          script.includes("container.json") &&
          script.includes("{project: (.project //")
        )
          return (
            (opts.hostContainers ?? [])
              .map((c) => JSON.stringify(c))
              .join("\n") + "\n"
          );
        const cat =
          /^cat '([^']+)\/containers\/([^/']+)\/manifest\.json'$/.exec(
            script.trim(),
          );
        if (cat) {
          const m = opts.hostManifests?.[cat[2]!];
          return m ? JSON.stringify(m) : "";
        }
        // The pod's read-back and probes.
        if (script.includes("disk-done=1"))
          return `disk-free-gib=${opts.hostDiskFreeGib ?? 500}\n${Object.entries(
            opts.hostVolumes ?? {},
          )
            .map(([name, kib]) => `disk-volume=${name}:${kib}\n`)
            .join("")}disk-done=1\n`;
        if (script.includes("pod-claim=")) {
          // The other pods' claims: given, else read from the fake host's own records.
          const except = /^EXCEPT='([^']*)'$/m.exec(script)?.[1];
          const derived = [
            ...(opts.hostContainers ?? []),
            ...Object.values(opts.hostRecords ?? {}),
          ]
            .map(
              (c) =>
                c as {
                  v?: number;
                  project?: string;
                  pod?: {
                    tailscaleHostname?: string;
                    tailscaleDeviceId?: string;
                  };
                },
            )
            .filter((c) => c.v === 2 && c.project !== except)
            .map(
              (c) =>
                `${c.project}:${c.pod?.tailscaleHostname ?? ""}:${c.pod?.tailscaleDeviceId ?? ""}`,
            );
          return (opts.hostClaims ?? derived)
            .map((c) => `pod-claim=${c}\n`)
            .join("");
        }
        if (script.includes("pod-record-begin")) {
          const project = /\/containers\/([^/']+)\/container\.json'/.exec(
            script,
          )?.[1];
          const record =
            project !== undefined && opts.goneProjects?.includes(project)
              ? undefined
              : ((project !== undefined
                  ? opts.hostRecords?.[project]
                  : undefined) ??
                opts.hostRecord ??
                (opts.hostContainers ?? []).find(
                  (c) =>
                    (c as { project?: string; v?: number }).project ===
                      project && ((c as { v?: number }).v ?? 0) > 0,
                ));
          // The script's own guard (podTeardownScript `onlyIfTearingDown`), as the host would answer it.
          if (
            script.includes("# pod-teardown-only-if-tearing-down") &&
            (record as { phase?: string } | undefined)?.phase !== "tearing-down"
          )
            return `pod-teardown-skipped=${project} is no longer tearing down\n`;
          const digest = fakeDigest(record);
          const rec = record
            ? `pod-record-begin\n${JSON.stringify(record, null, 2)}\npod-record-end\n`
            : "";
          const toks = Object.entries(opts.hostRedisTokens ?? {})
            .map(([svc, t]) => `pod-redis-token=${svc}:'${t}'\n`)
            .join("");
          const s3 = Object.entries(opts.hostS3Secrets ?? {})
            .map(([svc, t]) => `pod-s3-secret=${svc}:'${t}'\n`)
            .join("");
          const minted = Object.entries(opts.hostMinted ?? {})
            .flatMap(([svc, names]) =>
              Object.entries(names).map(
                ([n, v]) => `minted=${svc}:${n}:'${v}'\n`,
              ),
            )
            .join("");
          const key = opts.hostEgressKey
            ? `pod-egress-key='${opts.hostEgressKey}'\n`
            : "";
          // The host's ledger of proxy networks, only when the read asks.
          const slot = script.includes("pod-egress-slot=")
            ? `pod-egress-slot=${opts.hostEgressSlot ?? 0}\n`
            : "";
          const count = script.includes("pod-count=")
            ? `pod-count=${opts.hostPodCount ?? 0}\n`
            : "";
          const free = script.includes("disk-free-gib=")
            ? `disk-free-gib=${opts.hostDiskFreeGib ?? 500}\n`
            : "";
          return `${rec}pod-record-digest=${digest}\n${toks}${s3}${minted}${key}${slot}${count}${free}`;
        }
        if (script.includes("pod-selected=")) {
          // The upgrade block ran (a v1 record, the flag): what it copied is
          // what the script would compute — `--fresh`, the v1 member's
          // service, or nothing (the v1 repo is not a member).
          const rec = opts.hostRecord as
            | { v?: number; repo?: { url?: string; slug?: string } }
            | undefined;
          let up = "";
          if (rec?.v === 1 && script.includes("UPGRADED=1")) {
            const hit = [
              ...script.matchAll(
                /\[ "\$V1_SLUG" = '([^']*)' \] \|\| \[ "\$V1_URL" = '([^']*)' \]; then V1_MEMBER='([^']*)'/g,
              ),
            ].find((m) => m[1] === rec.repo?.slug || m[2] === rec.repo?.url);
            const copied = script.includes("FRESH=1")
              ? "none:fresh"
              : hit
                ? hit[3]!
                : `none:${rec.repo?.url ?? ""}`;
            up = `pod-upgraded=1\npod-upgrade-copied=${copied}\n`;
          }
          const stale = opts.hostStale ? `pod-stale=${opts.hostStale}\n` : "";
          return `${up}${stale}pod-selected=${opts.hostSelected ?? ""}\n`;
        }
        if (script.includes("factory-pod-select"))
          return `${opts.selectOutput ?? "selected"}\nselect-rc=${opts.selectRc ?? 0}\n`;
        if (script.includes("net-id=")) {
          const list = /^for c in (.*); do$/m.exec(script)?.[1] ?? "";
          const members = [...list.matchAll(/'([^']+)'/g)].map((m) => m[1]!);
          // A stray container: the old net id in its mode, or — `strayNs` —
          // the current id but another live namespace (net restarted in place).
          return (
            `net-id=${POD_NET_ID}\nnet-ns=net:[4026532001]\n` +
            members
              .map(
                (m) =>
                  `netns=${m}:container:${stray.has(m) ? "0".repeat(64) : POD_NET_ID} ns=net:[${strayNs.has(m) ? "4026539999" : "4026532001"}]`,
              )
              .join("\n") +
            "\n"
          );
        }
        if (script.includes("--force-recreate --no-deps")) {
          stray = new Set();
          strayNs = new Set();
          return "";
        }
        const iso = isolationAnswer(script);
        if (iso !== undefined) return iso;
        // The pod's posture, proved: net answers, every member is refused the
        // tailnet and the host, sudo is denied, the proxy's allowed name opens.
        if (script.includes('echo "posture=ready"')) {
          const out = ["posture=ready"];
          for (const m of script.matchAll(
            /^if docker exec -u '[^']+' '([^']+)' bash -c true/gm,
          )) {
            const svc = m[1]!.replace(/^dev-[^-]+-/, "").replace(/-1$/, "");
            if (script.includes("tailnet-probe="))
              out.push(`tailnet-probe=${svc}:refused`);
            if (script.includes("sudo-probe="))
              out.push(`sudo-probe=${svc}:denied`);
            if (script.includes("reach-probe="))
              out.push(`reach-probe=${svc}:bridge:refused`);
            if (script.includes("proxy-probe="))
              out.push(`proxy-probe=${svc}:open`);
          }
          return `${out.join("\n")}\n`;
        }
        if (script.includes("apex-target="))
          return "apex-target=present\napex-urls=\n";
        if (script.includes("member-port=")) {
          const want = /^WANT='([^']*)'$/m.exec(script)![1]!;
          return (
            want
              .split(" ")
              .map((spec) => {
                const [svc, port] = spec.split("=");
                return `member-port=${svc}:${port}:listening`;
              })
              .join("\n") + "\n"
          );
        }
        // Every member's app health, always 200: this fixture is about the
        // lifecycle/fleet-sync orchestration, not app-health failure modes
        // (verify.test.ts owns those in full).
        if (script.includes("member-health=")) {
          const m = /^PENDING='([\s\S]*?)'$/m.exec(script);
          const lines = (m?.[1] ?? "").split("\n").filter(Boolean);
          return (
            lines
              .map((line) => {
                const [svc, port] = line.split("\t");
                return `member-health=${svc}:${port}:200`;
              })
              .join("\n") + "\n"
          );
        }
        if (script.includes("iptables -t nat -S FACTORY_FRONT"))
          return opts.frontDoor === ""
            ? ""
            : `-N FACTORY_FRONT\n-A FACTORY_FRONT -p tcp -m tcp -j REDIRECT --to-ports ${opts.frontDoor ?? 2202}\n`;
        if (script.includes("factory-bootstrap ")) {
          const names = /^PENDING="([^"]*)"$/m.exec(script)![1]!;
          return (
            names
              .split(" ")
              .filter(Boolean)
              .map((c) => `factory-bootstrap ${c} ready=true running=true`)
              .join("\n") + "\n"
          );
        }
        if (script.includes("traefik-code="))
          return `traefik-code=${traefikCode}\n`;
        if (script.includes("ts-hostname=")) {
          // Answer for the container being probed (a fleet sync runs the
          // verbs for several developers through one fake) — a v1 `-app-1`
          // or a pod's `-net-1`; an explicit `opts.tailscale` still wins.
          const probed = /docker exec '([^']+)-(?:app|net)-1'/.exec(
            script,
          )?.[1];
          const hostname =
            opts.tailscale || !probed || probed === input.user
              ? ts.hostname
              : ts.hostname.replace(input.user, probed.replace(/^dev-/, ""));
          return `ts-hostname=${hostname}\nts-online=${ts.online}\nts-ip=${ts.ip}\nsshd=${ts.sshd ? "listening" : "missing"}\n`;
        }
        if (
          opts.rejoinAsRequestedHostname &&
          script.includes("tailscale up --auth-key=file:/dev/stdin")
        ) {
          ts.hostname = tsHost;
          ts.online = true;
          ts.ip = "100.64.0.5";
          rejoinCompleted = true;
        }
        return "";
      },
      waitReady: async () => {},
    },
    automation: { open: async () => handle },
    log: (l) => logs.push(l),
    now: () => new Date("2026-09-16T00:00:00Z"),
    root: REPO_ROOT,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    runLocal: async (script, o) => {
      computedRuns.push({ script, cwd: o.cwd });
      return "# resolved on the runner\nSANDBOX_TEMPLATE=tpl-123\n";
    },
  };
  return {
    deps,
    input,
    sshScripts,
    calls: ff.calls,
    logs,
    computedRuns,
    sleeps,
  };
}

/** The id the fake's `net` container reports; every member that is not `stray` is joined to it. */
const POD_NET_ID = "f".repeat(64);

export interface PodFixtureOptions {
  user?: string;
  /** The fleet entries (test/helpers/pod-read.ts); default: `hello` (redis + REST, ssh 2201) + `other` (a public port name, ssh 2202) + a workspace. */
  entries?: PodEntry[];
  pod?: PodReadOptions["pod"];
  entry?: string;
  fleetPath?: string;
}

/** The default two-member pod: `acme/hello` (redis + REST, health /healthz) and `acme/other` (port names `site` + `docs`), plus the `acme/notes` workspace; default `acme/other`. */
export function defaultPodEntries(): PodEntry[] {
  const hello = memberFile(
    3000,
    "web",
    {
      forwardPorts: [3000, 9229],
      portsAttributes: {
        "3000": { label: "web" },
        "9229": { label: "inspector" },
      },
    },
    {
      ports: {
        web: { public: true, default: true, health: "/healthz", auth: "none" },
      },
      services: {
        redis: {
          exports: {
            url: "REDIS_URL",
            restUrl: "REDIS_REST_URL",
            restToken: "REDIS_REST_TOKEN",
          },
        },
      },
    },
  );
  const other = memberFile(
    4321,
    "site",
    {
      forwardPorts: [4321, 4400],
      portsAttributes: { "4321": { label: "site" }, "4400": { label: "docs" } },
    },
    {
      ports: {
        site: { public: true, default: true, auth: "none" },
        docs: { public: true, auth: "none" },
      },
    },
  );
  return [
    { slug: "acme/hello", text: hello, ref: "develop", sha: "1".repeat(40) },
    { slug: "acme/other", text: other, ref: "main", sha: "2".repeat(40) },
    { slug: "acme/notes", ref: "main", sha: "3".repeat(40) },
  ];
}

/**
 * A `PodInput` for the fake's host (the same `acme-hel1` the v1 fixtures
 * use, so the fake's stack, secrets and probes answer for it), built the
 * way `input.ts` builds one from a fleet read.
 */
export function podInputFor(f: Fake, o: PodFixtureOptions = {}): PodInput {
  const read = podRead(o.entries ?? defaultPodEntries(), {
    pod: o.pod ?? { default: "acme/other" },
    host: f.input.spec,
  });
  const loaded = podInputFromRead(read, {
    user: o.user ?? f.input.user,
    fleetPath: o.fleetPath ?? "/fleet/factory.yml",
    entry: o.entry,
  });
  if (!loaded.ok)
    throw new Error(`pod fixture did not load: ${loaded.errors.join("; ")}`);
  if (!isPodInput(loaded.input)) throw new Error("not a pod input");
  return loaded.input;
}

/**
 * The provision script without its record guard: a test that RUNS one rendered script over a
 * host directory (the real shell computes its own digest, not the fake's) removes the guard so the
 * script under test is the part after it. The guard has its own executed test (pod-locking).
 */
export function stripPodGuard(script: string): string {
  return script.replace(
    /if \[ "\$\(pod_digest [^\n]*\n {2}echo "pod-guard=changed"\n {2}exit 0\nfi\n/,
    "",
  );
}

/** What the fake host answers for `pod-record-digest=` (the real one is computed by the host's shell). */
export function fakeDigest(record: object | undefined): string {
  return record
    ? `d${createHash("sha1").update(JSON.stringify(record)).digest("hex").slice(0, 12)}`
    : "absent";
}

/**
 * The record a pod already provisioned from `o` would leave on the host (what the host's
 * read-back answers for it), built the way a provision builds it. `patch` edits the result.
 */
export async function podRecordFixture(
  o: PodFixtureOptions = {},
  patch: (record: PodRecord) => void = () => {},
): Promise<PodRecord> {
  const probe = await containerFake({ user: o.user });
  const input = podInputFor(probe, o);
  const record = podRecord({
    pod: input.pod,
    members: input.members,
    selectedAt: "2026-09-15T00:00:00Z",
  });
  patch(record);
  return record;
}

/** The script that provisioned (the one carrying the compose heredoc). */
export function findScript(f: Fake, marker: string): string {
  const hit = f.sshScripts.find((s) => s.script.includes(marker));
  if (!hit) throw new Error(`no ssh script containing ${marker}`);
  return hit.script;
}

/** Extract one heredoc'd file from a remote script. */
export function heredocFile(script: string, file: string): string {
  const start = script.indexOf(`cat > '${file}' <<'FACTORY_FILE_EOF'\n`);
  if (start === -1) throw new Error(`script does not write ${file}`);
  const from = start + `cat > '${file}' <<'FACTORY_FILE_EOF'\n`.length;
  const end = script.indexOf("\nFACTORY_FILE_EOF\n", from);
  return `${script.slice(from, end)}\n`;
}

/**
 * What a correctly isolated host answers to the engine's isolation probes
 * (`isolationProbeScript`, `verifyFrontNetwork`), read from the script itself
 * the way the member-port fake reads its WANT list: every port the script asks
 * about is reset, loopback and the tailnet are let through, INPUT jumps to the
 * chain, and the project's front network holds its container and Traefik.
 * `broken` turns one fact off for a negative test.
 */
export function isolationAnswer(
  script: string,
  broken?: "port" | "return" | "hook" | "egress" | "shared-network",
): string | undefined {
  if (!script.includes("guard-port=") && !script.includes('echo "endpoints=')) {
    return undefined;
  }
  const out: string[] = [];
  const list = /^for p in ([\d ]+); do$/m.exec(script)?.[1];
  if (list) {
    const ports = list.split(" ").filter(Boolean);
    ports.forEach((p, i) =>
      out.push(
        `guard-port=${p}:${broken === "port" && i === 0 ? "open" : "reset"}`,
      ),
    );
    out.push("guard-return=lo:yes");
    out.push(`guard-return=tailscale0:${broken === "return" ? "no" : "yes"}`);
    out.push(`hooked=${broken === "hook" ? "no" : "yes"}`);
    // The outbound chain, only when the script asks (the pod wants one): the
    // IPv6 family's last rule is the fact `broken: "egress"` turns off.
    for (const t of ["iptables", "ip6tables"]) {
      if (!script.includes(`egress-hook=${t}:`)) continue;
      out.push(`egress-hook=${t}:yes`);
      out.push(
        `egress-final=${t}:${broken === "egress" && t === "ip6tables" ? "no" : "yes"}`,
      );
    }
  }
  const net = /docker ps --filter network='([^']+)-front'/.exec(script)?.[1];
  const project = net ?? "dev-alice";
  const container = script.includes("iptables -C")
    ? `${project}-net-1`
    : `${project}-app-1`;
  const names = [
    container,
    "traefik",
    ...(broken === "shared-network" ? ["dev-bob-net-1"] : []),
  ];
  out.push(`endpoints=${names.join(" ")} `);
  return `${out.join("\n")}\n`;
}
