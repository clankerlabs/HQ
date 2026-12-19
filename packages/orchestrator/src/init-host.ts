import { LOOPBACK_ZONE, parseImageSigner } from "./schema/refs.js";
import { webOrigin } from "./schema/origin.js";
import {
  TAILNET_DEVICE_SUFFIX,
  TAILNET_DOMAIN_PATTERN,
  servesOnTailnet,
  tailnetAppOrigin,
} from "./schema/tailnet.js";
import * as fs from "node:fs";
import * as path from "node:path";
import * as yaml from "yaml";
import { PLACEHOLDER_ACCOUNT, renderTemplate } from "./init.js";
import { HostSpecSchema, type HostSpec } from "./schema/host.js";
import { REPLICA, REPLICA_IMAGE_SIGNER, baseImageRef } from "./replica.js";
import { runtimeOf } from "./runtime/index.js";
import { ENGINE_VERSION } from "./engine-range.js";
import { FLEET_FILE } from "./fleet/fleet-file.js";
import {
  PROFILE_IDS,
  profileById,
  profilesOf,
  shapeOf,
  type ProfileId,
} from "./profiles.js";

/**
 * `orchestrator init host --profile <docker|kind|ssh|hetzner|aws> [--id <id>] …`
 * writes ONE file, `hosts/<id>.yml`: a host spec for the shape the profile
 * names, checked against the schema before it is written. It never overwrites,
 * and it ends with what a person still has to do — which secrets to store, by
 * name, read from the spec itself rather than a list kept beside it.
 *
 * A profile is ONE word: the mechanism or the vendor you hand HQ
 * (`test/naming-convention.test.ts` holds the list). The ones this release
 * writes are DATA (`templates/hosts/<profile>.yml.tpl`):
 *   docker      Docker on the machine hq runs on: no server, no zone, no key, names under localhost
 *   kind        a kind cluster HQ makes in that Docker: the same, with pods as Kubernetes objects
 *   ssh         a server you already have, on any cloud, reached over ssh: its own TLS, DNS by hand
 *   hetzner     the reference host HQ creates and pays for: no public port, tunnel, tailnet
 *   aws         a server HQ creates in one AWS account: instance, firewall, address, wildcard record, state
 *   kubernetes  a cluster you already have, reached with your kubeconfig: nothing is created outside it
 * Every profile is refused, with the reason, while the runtime it writes is not
 * built (src/runtime/): `kind` and `kubernetes` run pods on a cluster.
 */
/** Beside the repository templates, not among them: a host spec names its vendors by key. */
const HOST_TEMPLATE_DIR = path.resolve(__dirname, "..", "templates", "hosts");

/** The profiles, read from the one table (`profiles.ts`). */
export const HOST_PROFILES = PROFILE_IDS;
type HostProfile = ProfileId;

/** The profiles whose host is the machine hq runs on: no server, no zone, names under localhost. */
const ON_THIS_MACHINE: readonly HostProfile[] = ["docker", "kind"];

/** The id a profile on the machine hq runs on takes when `--id` is not given: the file is `hosts/local.yml`. */
const DEFAULT_ID: Partial<Record<HostProfile, string>> = {
  docker: "local",
  kind: "local",
};

/** The state backends each profile can be written with; the first is its default. */
const STATE_HOMES: Partial<Record<HostProfile, readonly string[]>> = {
  ssh: ["file", "s3", "r2"],
  kubernetes: ["file", "s3", "r2"],
  docker: ["file", "ephemeral"],
};

/** A host id: the file `hosts/<id>.yml`, the stack name, the tailnet device. */
export const HOST_ID = /^[a-z][a-z0-9-]{0,31}$/;
/** A kubeconfig context name: any text on one line (a managed cluster's is often an ARN or a URL). */
const CONTEXT = /^\P{Cc}+$/u;
/** The name of a Secret or an issuer in a cluster (a DNS subdomain). */
const KUBE_NAME = /^[a-z0-9]([-a-z0-9.]{0,251}[a-z0-9])?$/;
const IMAGE_NAMESPACE = /^[a-z0-9.-]+(:\d+)?(\/[a-z0-9._-]+)+$/;
const ZONE = /^[a-z0-9.-]+\.[a-z]{2,}$/;

export interface InitHostOptions {
  /** The repository's root (the file lands in `<dir>/hosts/<id>.yml`). */
  dir: string;
  profile?: string | undefined;
  id?: string | undefined;
  zone?: string | undefined;
  /** The certificate authority's account contact (`ssh`, `aws`). */
  email?: string | undefined;
  /** `ssh`: the server's public address and login. */
  address?: string | undefined;
  sshUser?: string | undefined;
  /** `ssh` and `docker`: where the state lives. Default `file`, or `ephemeral` for `docker` when `ci`. */
  state?: string | undefined;
  /**
   * The run says it is a CI job (`CI` set, as every CI service sets it): a `docker` host is
   * then thrown away with the runner, and its state is `ephemeral` unless `--state` says otherwise.
   */
  ci?: boolean | undefined;
  /** `docker`, `kind`: the loopback port the names answer on, when 80 is taken. */
  port?: string | undefined;
  /** `kubernetes`: the kubeconfig context of the cluster. */
  context?: string | undefined;
  /** `kubernetes`: the context's user signs in by running a program (`transport.kube.allowExecPlugins`). */
  allowExecPlugins?: boolean | undefined;
  /** `kubernetes`: the front door's Service is a `LoadBalancer`. */
  loadBalancer?: boolean | undefined;
  /** `kubernetes`: terminate TLS at the Gateway with this Secret (default `hq-tls` when `certIssuer` is given). */
  tlsSecret?: string | undefined;
  /** `kubernetes`: an issuer cert-manager already has, which keeps the Gateway's Secret. */
  certIssuer?: string | undefined;
  /** `aws`, or `--state s3`. */
  region?: string | undefined;
  instanceType?: string | undefined;
  hostedZone?: string | undefined;
  /** `hetzner`, or `--state r2`: the edge account id (32 hex). */
  account?: string | undefined;
  serverType?: string | undefined;
  location?: string | undefined;
  tag?: string | undefined;
  /** Render and check the file, write nothing (and do not look for one that is there): the spec a profile writes by default. */
  dryRun?: boolean | undefined;
  /** Add the `gateway:` block (the sign-in service and the pods' coordination). */
  gateway?: boolean | undefined;
  /** `docker`, with `--gateway`: put the gateway and the app on this tailnet (`tail1234.ts.net`), over HTTPS. */
  tailnet?: string | undefined;
  /** The gateway image's exact release tag. Default: the release this engine is. */
  gatewayTag?: string | undefined;
  /** The registry namespace the host's images come from (`ghcr.io/acme`). Default: this replica's, with a next step to replace it. */
  imageNamespace?: string | undefined;
  /** The GitHub repository whose `images.yml` signs the images (`acme/hq`). Required with `imageNamespace`; default: this replica's. */
  imageSigner?: string | undefined;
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
  docker: [],
  kind: [],
  ssh: ["address", "email"],
  kubernetes: ["context"],
  hetzner: ["account"],
  aws: ["region", "hostedZone", "email"],
};

const FLAG: Partial<Record<keyof InitHostOptions, string>> = {
  allowExecPlugins: "allow-exec-plugins",
  certIssuer: "cert-issuer",
  loadBalancer: "load-balancer",
  tlsSecret: "tls-secret",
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
  // A profile whose runtime this release does not build is refused, with the runtime's reason.
  const runtime = runtimeOf({ runtime: profileById(profile).runtime });
  if (!runtime.built) {
    errors.push(
      `--profile ${profile}: ${runtime.notBuilt} (\`--profile docker\` writes that; \`ssh\`, \`hetzner\` or \`aws\` for a server)`,
    );
    return fail();
  }
  const id = opts.id ?? DEFAULT_ID[profile] ?? "";
  if (!HOST_ID.test(id))
    errors.push(
      "--id is required: lowercase letters, digits and dashes (at most 32), starting with a letter",
    );
  const machine = ON_THIS_MACHINE.includes(profile);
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
      "imageSigner",
      "privateImages",
    ] as const)
      if (opts[k] !== undefined && opts[k] !== false)
        errors.push(
          `${flag(k)} belongs to the profiles with a server: --profile ${profile} serves names under localhost and builds its images on this machine`,
        );
    if (
      opts.port !== undefined &&
      !(/^\d{1,5}$/.test(opts.port) && +opts.port >= 1 && +opts.port <= 65535)
    )
      errors.push(`--port \`${opts.port}\` is not a port (1 to 65535)`);
  } else {
    if (opts.port !== undefined)
      errors.push("--port belongs to --profile docker or kind");
    // A cluster you already have creates no server and holds no ssh login.
    if (profile === "kubernetes")
      for (const k of [
        "email",
        "address",
        "sshUser",
        "instanceType",
        "hostedZone",
        "serverType",
        "location",
        "tag",
      ] as const)
        if (opts[k] !== undefined)
          errors.push(
            `${flag(k)} belongs to the profiles with a server: --profile kubernetes creates none, and reaches the cluster's API with your kubeconfig`,
          );
    if (!ZONE.test(zone))
      errors.push(
        "--zone is required: the DNS zone the names live in (`dev.example.com`)",
      );
  }
  if (profile !== "kubernetes")
    for (const k of [
      "context",
      "allowExecPlugins",
      "loadBalancer",
      "tlsSecret",
      "certIssuer",
    ] as const)
      if (opts[k] !== undefined && opts[k] !== false)
        errors.push(`${flag(k)} belongs to --profile kubernetes`);
  if (opts.context !== undefined && !CONTEXT.test(opts.context))
    errors.push(
      `--context \`${opts.context}\` is not a kubeconfig context name (one line, no control characters)`,
    );
  for (const k of ["tlsSecret", "certIssuer"] as const)
    if (opts[k] !== undefined && !KUBE_NAME.test(opts[k]!))
      errors.push(
        `${flag(k)} \`${opts[k]}\` is not a name a cluster takes (lowercase letters, digits, \`-\` and \`.\`)`,
      );
  for (const k of REQUIRED[profile])
    if (!opts[k])
      errors.push(`${flag(k)} is required for --profile ${profile}`);
  const homes = STATE_HOMES[profile];
  const state =
    opts.state ??
    (machine && opts.ci ? "ephemeral" : homes ? homes[0] : undefined);
  if (opts.state !== undefined && !homes)
    errors.push(
      `--state belongs to --profile ssh or docker (the ${profile} profile keeps its state in the same account)`,
    );
  if (state !== undefined && homes && !homes.includes(state))
    errors.push(`--state \`${state}\` is not one of ${homes.join(", ")}`);
  if (state === "s3" && !opts.region)
    errors.push("--region is required for --state s3");
  if (state === "r2" && !opts.account)
    errors.push("--account is required for --state r2");
  if (opts.account !== undefined && !/^[0-9a-f]{32}$/.test(opts.account))
    errors.push(
      `--account \`${opts.account}\` is not an account id (32 hex characters)`,
    );
  if (opts.tailnet !== undefined && !machine)
    errors.push(
      "--tailnet belongs to --profile docker (a server is reached on its own address)",
    );
  if (opts.tailnet !== undefined && !opts.gateway)
    errors.push(
      "--tailnet belongs to --gateway: the gateway is what the tailnet device serves",
    );
  if (opts.tailnet !== undefined && !TAILNET_DOMAIN_PATTERN.test(opts.tailnet))
    errors.push(
      `--tailnet \`${opts.tailnet}\` is not a tailnet's DNS name (\`tail1234.ts.net\`; the admin console's DNS page shows it)`,
    );
  if (opts.gatewayTag !== undefined && !opts.gateway)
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
  if (
    opts.imageSigner !== undefined &&
    parseImageSigner(opts.imageSigner) === undefined
  )
    errors.push(
      `--image-signer \`${opts.imageSigner}\` is not a signer: a GitHub repository and the branch its image pipeline runs on (\`owner/name@branch\`)`,
    );
  if (opts.imageNamespace !== undefined && opts.imageSigner === undefined)
    errors.push(
      "--image-signer is required with --image-namespace: the GitHub repository and branch whose `images.yml` builds and signs the images there (`acme/hq@main`); a host runs an image only with that signature",
    );
  if (opts.imageSigner !== undefined && opts.imageNamespace === undefined)
    errors.push(
      "--image-signer belongs to --image-namespace (with no namespace the host pulls this replica's images, which this replica signs)",
    );
  if (errors.length) return fail();

  const dir = path.resolve(opts.dir);
  const rel = path.join("hosts", `${id}.yml`);
  const file = path.join(dir, rel);
  if (!opts.dryRun && fs.existsSync(file)) {
    errors.push(
      `refusing to overwrite: ${rel} already exists in ${dir}. Nothing was written.`,
    );
    return fail();
  }

  const cluster = {
    tls: opts.tlsSecret !== undefined || opts.certIssuer !== undefined,
    tlsSecret: opts.tlsSecret ?? "hq-tls",
    any:
      opts.loadBalancer === true ||
      opts.tlsSecret !== undefined ||
      opts.certIssuer !== undefined,
  };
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
      stateFile: state === "file" ? "1" : undefined,
      stateEphemeral: state === "ephemeral" ? "1" : undefined,
      stateS3: state === "s3" ? "1" : undefined,
      stateR2: state === "r2" ? "1" : undefined,
      gateway: opts.gateway ? "1" : undefined,
      tailnet: opts.tailnet ? "1" : undefined,
      noTailnet: opts.tailnet ? undefined : "1",
      tailnetDomain: opts.tailnet,
      gatewayHost: opts.tailnet
        ? `${id}${TAILNET_DEVICE_SUFFIX}.${opts.tailnet}`
        : "gateway.localhost",
      noGateway: opts.gateway ? undefined : "1",
      imageNamespace: opts.imageNamespace ?? REPLICA.imageNamespace,
      imageSigner: opts.imageSigner ?? REPLICA_IMAGE_SIGNER,
      privateImages: opts.privateImages ? "1" : undefined,
      gatewayTag: opts.gatewayTag ?? `v${ENGINE_VERSION}`,
      port:
        opts.port !== undefined && opts.port !== "80" ? opts.port : undefined,
      // A host that terminates its own TLS has no edge account to publish the
      // app to, so it serves the app itself; the reference host keeps its own.
      gatewayAppOnHost: opts.gateway && profile !== "hetzner" ? "1" : undefined,
      // A cluster: the context is quoted (an ARN or a URL is a legal name, and a plain scalar may not be).
      context:
        opts.context !== undefined ? JSON.stringify(opts.context) : undefined,
      allowExec: opts.allowExecPlugins ? "1" : undefined,
      clusterIngress: cluster.any ? "1" : undefined,
      loadBalancer: opts.loadBalancer ? "1" : undefined,
      tls: cluster.tls ? "1" : undefined,
      tlsSecret: cluster.tlsSecret,
      certIssuer: opts.certIssuer,
      tlsOwn: cluster.tls && opts.certIssuer === undefined ? "1" : undefined,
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
  // The template is the profile's shape: a file that would read as another profile is a template's mistake.
  if (!profilesOf(spec).some((p) => p.id === profile)) {
    errors.push(
      `the ${profile} template writes a host that is not the ${profile} profile's shape (${shapeOf(profileById(profile))})`,
    );
    return fail();
  }
  if (!opts.dryRun) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text, { flag: "wx" });
  }
  return {
    ok: true,
    written: opts.dryRun ? [] : [rel],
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
  if (profile === "docker") return machineSteps(spec);
  if (profile === "kind") return kindSteps(spec);
  if (profile === "kubernetes") return clusterSteps(spec, defaultNamespace);
  const next: string[] = [];
  const home = spec.state.orchestrator?.backend ?? "r2";
  if (home === "r2")
    next.push(
      "export REPLICATOR_STATE_TOKEN: a token of the account above that can read and write its object storage (it opens the state and the secret store)",
    );
  if (home === "s3" || profile === "aws")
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

/**
 * The steps of a host that is this machine: no account, no record, no server to wait for. Without
 * a gateway nobody signs in and nothing is stored: the images, the host, then one container of a
 * public repository from its dev-container file. With one, the GitHub App comes first.
 */
function machineSteps(spec: HostSpec): string[] {
  const id = spec.id;
  if (!spec.gateway) {
    const file = "../<repo>/.devcontainer/devcontainer.json";
    return [
      `build the images on this machine (a few minutes, once per release): \`orchestrator host images --host ${id}\``,
      `start the host: \`orchestrator host up --host ${id}\``,
      `write the dev-container file of one public repository on the image the host builds (\`orchestrator init devcontainer --dir ../<repo> --image ${baseImageRef(spec.image?.namespace)}\`), with \`customizations.orchestrator.repo.url\` set to it; the container runs what its \`Procfile.dev\` lists, and the default port's health path must answer HTTP 200`,
      `start the container: \`orchestrator container provision --host ${id} --user <your GitHub login> --repo ${file}\`, then \`orchestrator container shell\` with the same flags`,
      "nobody signs in to this host: for the sign-in and a pod from a fleet file, write a host file with `--gateway`",
    ];
  }
  if (servesOnTailnet(spec)) return tailnetSteps(spec);
  return [
    `see the two things still needed (the GitHub App and the broker secret): \`orchestrator setup plan --host ${id}\``,
    `create the GitHub App: \`orchestrator setup github-app --host ${id}\` prints a link you open on any device (a phone will do), then \`--sealed\` takes the sealed code the page shows`,
    `build the images on this machine (a few minutes, once per release): \`orchestrator host images --host ${id}\``,
    `write the fleet file if there is none (\`orchestrator init fleet\`), then start the host: \`orchestrator host up --host ${id} --fleet ${FLEET_FILE}\``,
    `start your pod: \`orchestrator container provision --host ${id} --user <your GitHub login> --repo ${FLEET_FILE}\`, then \`orchestrator container shell\` with the same flags`,
    `open ${webOrigin(spec, "app.localhost")} and sign in with GitHub`,
  ];
}

/** The steps of a machine whose gateway and app are on the owner's tailnet: the tailnet's own two settings come first. */
function tailnetSteps(spec: HostSpec): string[] {
  const id = spec.id;
  const t = spec.ingress.tailnet!;
  const host = spec.gateway!.host;
  return [
    `in the tailnet's settings (DNS), switch HTTPS certificates on once; \`host up\` checks it and says so`,
    `in the tailnet's policy, let ${t.tag} be owned by the OAuth client and reached by the people who may sign in, then create the OAuth client (scopes \`auth_keys\` write, \`devices:core\` read) and store its id and secret: \`orchestrator setup plan --host ${id}\` lists the names and the command for each`,
    `create the GitHub App: \`orchestrator setup github-app --host ${id}\` prints a link you open on any device (a phone will do), then \`--sealed\` takes the sealed code the page shows`,
    `build the images on this machine (a few minutes, once per release): \`orchestrator host images --host ${id}\``,
    `write the fleet file if there is none (\`orchestrator init fleet\`), then start the host: \`orchestrator host up --host ${id} --fleet ${FLEET_FILE}\``,
    `start your pod: \`orchestrator container provision --host ${id} --user <your GitHub login> --repo ${FLEET_FILE}\``,
    `from a device on the tailnet open ${tailnetAppOrigin(host)} and sign in with GitHub; \`hq login --server https://${host}\` signs the command line in (nothing answers outside the tailnet)`,
  ];
}

/** The steps of a cluster you already have: what to check in the cluster, then the plan, which names every object. */
function clusterSteps(spec: HostSpec, defaultNamespace: boolean): string[] {
  const id = spec.id;
  const tls = spec.ingress.cluster?.tls;
  const ns = `${id}-system`;
  const next = [
    `check that your kubeconfig reaches it with the context \`${spec.transport.kube?.context ?? "(the file's current one)"}\`, as a user that may create namespaces, cluster roles and resource definitions, workloads, Services, Secrets and claims, on nodes that enforce NetworkPolicy`,
    `see which credentials are still needed, where each comes from and who acts: \`orchestrator setup plan --host ${id}\``,
    `preview it: \`orchestrator plan host ${id}\` (it names every object the host will make in the cluster; nothing is changed)`,
  ];
  if (tls && !tls.certManager)
    next.push(
      `make the certificate the Gateway serves: \`kubectl -n ${ns} create secret tls ${tls.secretName} --cert <file> --key <file>\` (the namespace exists after \`host up\`; the HTTPS listener has none until then)`,
    );
  if (tls?.certManager)
    next.push(
      `have cert-manager and the ${tls.certManager.kind === "issuer" ? "Issuer" : "ClusterIssuer"} \`${tls.certManager.issuer}\` in the cluster: the engine declares the Certificate and installs neither (a wildcard name needs an issuer that solves DNS-01)`,
    );
  next.push(
    `create one wildcard record, \`*.${spec.dns.zones[0]}\`, at the front door's address (${spec.ingress.cluster?.loadBalancer ? "the load balancer's, once the cloud gives it one" : "what you put in front of it: a load balancer, a tunnel or a node's address"})`,
    `create and configure it: \`orchestrator host up --host ${id}\``,
  );
  if (defaultNamespace)
    next.push(
      `set \`image.namespace\` in hosts/${id}.yml to the registry namespace your own image pipeline pushes to (the cluster pulls its images from there; it names this replica's now, a default kept for one release)`,
    );
  return next;
}

/** The steps of a kind cluster on this machine: the cluster is a step of `host up`. */
function kindSteps(spec: HostSpec): string[] {
  const id = spec.id;
  return [
    `preview it: \`orchestrator plan host ${id}\` (it lists the kind binary and the cluster, \`hq-${id}\`; nothing is changed)`,
    `build the images on this machine (a few minutes, once per release): \`orchestrator host images --host ${id}\``,
    `make the cluster and start the host: \`orchestrator host up --host ${id}\` (the kind binary is fetched and checked, then the cluster is made in Docker)`,
    `remove it all, the cluster included: \`orchestrator host down --host ${id}\``,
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
