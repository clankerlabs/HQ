import { LOOPBACK_ZONE } from "./schema/refs.js";
import { webOrigin } from "./schema/origin.js";
import * as fs from "node:fs";
import * as path from "node:path";
import * as yaml from "yaml";
import { PLACEHOLDER_ACCOUNT, renderTemplate } from "./init.js";
import { HostSpecSchema, type HostSpec } from "./schema/host.js";
import { REPLICA } from "./replica.js";
import { ENGINE_VERSION } from "./engine-range.js";
import { FLEET_FILE } from "./fleet/fleet-file.js";

/**
 * `orchestrator init host --profile <own-server|aws|hetzner> --id <id> --zone <zone> …`
 * writes ONE file, `hosts/<id>.yml`: a host spec for the shape the profile
 * names, checked against the schema before it is written. It never overwrites,
 * and it ends with what a person still has to do — which secrets to store, by
 * name, read from the spec itself rather than a list kept beside it.
 *
 * The profiles are DATA (`templates/hosts/*.yml.tpl`):
 *   this-machine  the machine hq runs on: no server, no zone, no key, names under localhost
 *   own-server  a server you already run, on any cloud: ssh, its own TLS, DNS by hand
 *   aws         one AWS account: instance, firewall, address, wildcard record, state
 *   hetzner     the reference host: no public port, tunnel, tailnet
 */
/** Beside the repository templates, not among them: a host spec names its vendors by key. */
const HOST_TEMPLATE_DIR = path.resolve(__dirname, "..", "templates", "hosts");

export const HOST_PROFILES = [
  "this-machine",
  "own-server",
  "aws",
  "hetzner",
] as const;
type HostProfile = (typeof HOST_PROFILES)[number];

const STATE_HOMES = ["local", "aws", "cloudflare"] as const;

/** A host id: the file `hosts/<id>.yml`, the stack name, the tailnet device. */
export const HOST_ID = /^[a-z][a-z0-9-]{0,31}$/;
const IMAGE_NAMESPACE = /^[a-z0-9.-]+(:\d+)?(\/[a-z0-9._-]+)+$/;
const ZONE = /^[a-z0-9.-]+\.[a-z]{2,}$/;

export interface InitHostOptions {
  /** The repository's root (the file lands in `<dir>/hosts/<id>.yml`). */
  dir: string;
  profile?: string | undefined;
  id?: string | undefined;
  zone?: string | undefined;
  /** The certificate authority's account contact (`own-server`, `aws`). */
  email?: string | undefined;
  /** `own-server`: the server's public address and login. */
  address?: string | undefined;
  sshUser?: string | undefined;
  /** `own-server`: where the state lives. Default `local`. */
  state?: string | undefined;
  /** `this-machine`: the loopback port the names answer on, when 80 is taken. */
  port?: string | undefined;
  /** `aws`, or `--state aws`. */
  region?: string | undefined;
  instanceType?: string | undefined;
  hostedZone?: string | undefined;
  /** `hetzner`, or `--state cloudflare`: the edge account id (32 hex). */
  account?: string | undefined;
  serverType?: string | undefined;
  location?: string | undefined;
  tag?: string | undefined;
  /** Add the `gateway:` block (the sign-in service and the pods' coordination). */
  gateway?: boolean | undefined;
  /** The gateway image's exact release tag. Default: the release this engine is. */
  gatewayTag?: string | undefined;
  /** The registry namespace the host's images come from (`ghcr.io/acme`). Default: this replica's, with a next step to replace it. */
  imageNamespace?: string | undefined;
  /** The images this host pulls are private: add `image.pull` (a registry read token). */
  privateImages?: boolean | undefined;
}

export interface InitHostResult {
  ok: boolean;
  /** The file written, relative to `dir`. */
  written: string[];
  errors: string[];
  next: string[];
  /** The spec the file parses to (absent on a refusal). */
  spec?: HostSpec;
}

/** What each profile cannot be written without. */
const REQUIRED: Record<HostProfile, (keyof InitHostOptions)[]> = {
  "this-machine": [],
  "own-server": ["address", "email"],
  aws: ["region", "hostedZone", "email"],
  hetzner: ["account"],
};

const FLAG: Partial<Record<keyof InitHostOptions, string>> = {
  hostedZone: "hosted-zone",
  sshUser: "ssh-user",
  instanceType: "instance-type",
  serverType: "server-type",
};
const flag = (k: keyof InitHostOptions) => `--${FLAG[k] ?? k}`;

export function initHost(opts: InitHostOptions): InitHostResult {
  const errors: string[] = [];
  const fail = (): InitHostResult => ({
    ok: false,
    written: [],
    errors,
    next: [],
  });
  const profile = opts.profile as HostProfile | undefined;
  if (!profile || !(HOST_PROFILES as readonly string[]).includes(profile)) {
    errors.push(
      `--profile ${opts.profile ? `\`${opts.profile}\` is not` : "is required:"} one of ${HOST_PROFILES.join(", ")}`,
    );
    return fail();
  }
  const id = opts.id ?? "";
  if (!HOST_ID.test(id))
    errors.push(
      "--id is required: lowercase letters, digits and dashes (at most 32), starting with a letter",
    );
  const machine = profile === "this-machine";
  const zone = machine ? "localhost" : (opts.zone ?? "");
  if (machine) {
    // Everything that names a server, a zone or an account belongs to the other profiles.
    for (const k of [
      "zone",
      "email",
      "address",
      "sshUser",
      "region",
      "instanceType",
      "hostedZone",
      "account",
      "serverType",
      "location",
      "tag",
      "imageNamespace",
      "privateImages",
    ] as const)
      if (opts[k] !== undefined && opts[k] !== false)
        errors.push(
          `${flag(k)} belongs to the profiles with a server: this-machine serves names under localhost and builds its images here`,
        );
    if (
      opts.port !== undefined &&
      !(/^\d{1,5}$/.test(opts.port) && +opts.port >= 1 && +opts.port <= 65535)
    )
      errors.push(`--port \`${opts.port}\` is not a port (1 to 65535)`);
  } else {
    if (opts.port !== undefined)
      errors.push("--port belongs to --profile this-machine");
    if (!ZONE.test(zone))
      errors.push(
        "--zone is required: the DNS zone the names live in (`dev.example.com`)",
      );
  }
  for (const k of REQUIRED[profile])
    if (!opts[k])
      errors.push(`${flag(k)} is required for --profile ${profile}`);
  const state = opts.state ?? (profile === "own-server" ? "local" : undefined);
  if (opts.state !== undefined && profile !== "own-server")
    errors.push(
      `--state belongs to --profile own-server (the ${profile} profile keeps its state in the same account)`,
    );
  if (
    state !== undefined &&
    !(STATE_HOMES as readonly string[]).includes(state)
  )
    errors.push(`--state \`${state}\` is not one of ${STATE_HOMES.join(", ")}`);
  if (state === "aws" && !opts.region)
    errors.push("--region is required for --state aws");
  if (state === "cloudflare" && !opts.account)
    errors.push("--account is required for --state cloudflare");
  if (opts.account !== undefined && !/^[0-9a-f]{32}$/.test(opts.account))
    errors.push(
      `--account \`${opts.account}\` is not an account id (32 hex characters)`,
    );
  if (opts.gatewayTag !== undefined && !opts.gateway && !machine)
    errors.push("--gateway-tag belongs to --gateway");
  if (
    opts.gatewayTag !== undefined &&
    !/^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(opts.gatewayTag)
  )
    errors.push(`--gateway-tag \`${opts.gatewayTag}\` is not an image tag`);
  if (
    opts.imageNamespace !== undefined &&
    !IMAGE_NAMESPACE.test(opts.imageNamespace)
  )
    errors.push(
      `--image-namespace \`${opts.imageNamespace}\` is not a registry namespace (\`ghcr.io/acme\`, no tag, no trailing slash)`,
    );
  if (errors.length) return fail();

  const dir = path.resolve(opts.dir);
  const rel = path.join("hosts", `${id}.yml`);
  const file = path.join(dir, rel);
  if (fs.existsSync(file)) {
    errors.push(
      `refusing to overwrite: ${rel} already exists in ${dir}. Nothing was written.`,
    );
    return fail();
  }

  const text = renderTemplate(
    fs.readFileSync(path.join(HOST_TEMPLATE_DIR, `${profile}.yml.tpl`), "utf8"),
    {
      id,
      zone,
      app: `${id}-host`,
      email: opts.email,
      address: opts.address,
      sshUser: opts.sshUser ?? "root",
      region: opts.region,
      instanceType: opts.instanceType ?? "t3.large",
      hostedZone: opts.hostedZone,
      account: opts.account ?? PLACEHOLDER_ACCOUNT,
      serverType: opts.serverType ?? "cpx32",
      location: opts.location ?? "hel1",
      tag: opts.tag ?? "tag:dev-env",
      stateLocal: state === "local" ? "1" : undefined,
      stateAws: state === "aws" ? "1" : undefined,
      stateCloudflare: state === "cloudflare" ? "1" : undefined,
      gateway: opts.gateway ? "1" : undefined,
      imageNamespace: opts.imageNamespace ?? REPLICA.imageNamespace,
      privateImages: opts.privateImages ? "1" : undefined,
      gatewayTag: opts.gatewayTag ?? `v${ENGINE_VERSION}`,
      port:
        opts.port !== undefined && opts.port !== "80" ? opts.port : undefined,
      // A host that terminates its own TLS has no edge account to publish the
      // app to, so it serves the app itself; the reference host keeps its own.
      gatewayAppOnHost: opts.gateway && profile !== "hetzner" ? "1" : undefined,
    },
  );

  // Never write a file the engine would then refuse.
  const parsed = HostSpecSchema.safeParse(yaml.parse(text));
  if (!parsed.success) {
    for (const i of parsed.error.issues)
      errors.push(`${i.path.join(".") || "(spec)"}: ${i.message}`);
    return fail();
  }
  const spec = parsed.data;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, { flag: "wx" });
  return {
    ok: true,
    written: [rel],
    errors: [],
    next: nextSteps(spec, profile, opts.imageNamespace === undefined),
    spec,
  };
}

/** What is left for a person, derived from the spec that was written. */
function nextSteps(
  spec: HostSpec,
  profile: HostProfile,
  defaultNamespace: boolean,
): string[] {
  if (profile === "this-machine") return machineSteps(spec);
  const next: string[] = [];
  const home = spec.state.orchestrator?.backend ?? "cloudflare";
  if (home === "cloudflare")
    next.push(
      "export REPLICATOR_STATE_TOKEN: a token of the account above that can read and write its object storage (it opens the state and the secret store)",
    );
  if (home === "aws" || profile === "aws")
    next.push(
      "have AWS credentials in the environment (a role or a profile) for the account and region above",
    );
  next.push(
    `see which credentials are still needed, where each comes from and who acts: \`orchestrator setup plan --host ${spec.id}\``,
  );
  if (spec.dns.provider === "manual")
    next.push(
      `create one wildcard record, \`*.${spec.dns.zones[0]}\`, pointing at the server (\`host up\` prints the exact record)`,
    );
  next.push(
    `preview it: \`orchestrator plan host ${spec.id}\` (nothing is changed)`,
    `create and configure it: \`orchestrator host up --host ${spec.id}\``,
    spec.gateway
      ? "to give people containers on it, write the repositories' dev-container files and the fleet file (`orchestrator init devcontainer`, `orchestrator init fleet`), then `orchestrator host up --host " +
          spec.id +
          ` --fleet ${FLEET_FILE}\``
      : "to give people containers on it, add a `gateway:` block (re-run with `--gateway`, or the quickstart) and a fleet file",
  );
  if (defaultNamespace)
    next.push(
      `set \`image.namespace\` in hosts/${spec.id}.yml to the registry namespace your own image pipeline pushes to (it names this replica's now, a default kept for one release; \`orchestrator doctor\` warns while it is unchanged)`,
    );
  return next;
}

/** The steps of a host that is this machine: no account, no record, no server to wait for. */
function machineSteps(spec: HostSpec): string[] {
  const id = spec.id;
  return [
    `see the two things still needed (the GitHub App and the broker secret): \`orchestrator setup plan --host ${id}\``,
    `create the GitHub App, one approval in the browser: \`orchestrator setup github-app --host ${id}\``,
    `build the images on this machine (a few minutes, once per release): \`orchestrator host images --host ${id}\``,
    `write the fleet file if there is none (\`orchestrator init fleet\`), then start the host: \`orchestrator host up --host ${id} --fleet ${FLEET_FILE}\``,
    `start your pod: \`orchestrator container provision --host ${id} --user <your GitHub login> --repo ${FLEET_FILE}\`, then \`orchestrator container shell\` with the same flags`,
    `open ${webOrigin(spec, "app.localhost")} and sign in with GitHub`,
  ];
}

export function renderInitHost(r: InitHostResult): string {
  if (!r.ok) return r.errors.map((e) => `error: ${e}`).join("\n");
  return [
    `wrote ${r.written.join(", ")}`,
    "next:",
    ...r.next.map((n, i) => `  ${i + 1}. ${n}`),
  ].join("\n");
}

/**
 * The records a `dns.provider: manual` host still needs once its address is
 * known: one wildcard record per zone, as `host up` prints them. Empty for any
 * provider that writes the records itself.
 */
export function manualDnsRecords(spec: HostSpec, address: string): string[] {
  if (spec.dns.provider !== "manual") return [];
  const type = address.includes(":") ? "AAAA" : "A";
  // Every name under `localhost` already is the loopback: there is nothing to create.
  return spec.dns.zones
    .filter((z) => z !== LOOPBACK_ZONE)
    .map((z) => `*.${z}  ${type}  ${address}`);
}
