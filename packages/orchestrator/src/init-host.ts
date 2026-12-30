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
import {
  readTerraformFolder,
  terraformFoldersIn,
  type TerraformFolderFound,
} from "./providers/terraform-folder.js";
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
 * `orchestrator init host --profile <docker|ssh|hetzner|aws> [--id <id>] …`
 * writes ONE file, `hosts/<id>.yml`: a host spec for the shape the profile
 * names, checked against the schema before it is written. It never overwrites,
 * and it ends with what a person still has to do — which secrets to store, by
 * name, read from the spec itself rather than a list kept beside it.
 *
 * A profile is ONE word: the mechanism or the vendor you hand HQ
 * (`test/naming-convention.test.ts` holds the list). The ones this release
 * writes are DATA (`templates/hosts/<profile>.yml.tpl`):
 *   docker      Docker on the machine hq runs on: no server, no zone, no key, names under localhost
 *   ssh         a server you already have, on any cloud, reached over ssh: its own TLS, DNS by hand
 *   hetzner     the reference host HQ creates and pays for: no public port, tunnel, tailnet
 *   aws         a server HQ creates in one AWS account: instance, firewall, address, wildcard record, state
 */
/** Beside the repository templates, not among them: a host spec names its vendors by key. */
const HOST_TEMPLATE_DIR = path.resolve(__dirname, "..", "templates", "hosts");

/** The profiles, read from the one table (`profiles.ts`). */
export const HOST_PROFILES = PROFILE_IDS;
type HostProfile = ProfileId;

/** The profiles whose host is the machine hq runs on: no server, no zone, names under localhost. */
const ON_THIS_MACHINE: readonly HostProfile[] = ["docker"];

/** The id a profile on the machine hq runs on takes when `--id` is not given: the file is `hosts/local.yml`. */
const DEFAULT_ID: Partial<Record<HostProfile, string>> = {
  docker: "local",
};

/** The state backends each profile can be written with; the first is its default. */
const STATE_HOMES: Partial<Record<HostProfile, readonly string[]>> = {
  ssh: ["file", "s3", "r2"],
  docker: ["file", "ephemeral"],
};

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
  /** The certificate authority's account contact (`ssh`, `aws`). */
  email?: string | undefined;
  /** `ssh`: the server's public address and login. */
  address?: string | undefined;
  sshUser?: string | undefined;
  /** `ssh`: the Terraform folder that declares the server, in place of `address`. */
  terraform?: string | undefined;
  /** The output of that folder that holds the server's address. Default: the one whose name says so. */
  terraformOutput?: string | undefined;
  /** `ssh`: the checkouts to look for such a folder in, when neither it nor an address is given. */
  checkouts?: readonly string[] | undefined;
  /** `ssh` and `docker`: where the state lives. Default `file`, or `ephemeral` for `docker` when `ci`. */
  state?: string | undefined;
  /**
   * The run says it is a CI job (`CI` set, as every CI service sets it): a `docker` host is
   * then thrown away with the runner, and its state is `ephemeral` unless `--state` says otherwise.
   */
  ci?: boolean | undefined;
  /** `docker`: the loopback port the names answer on, when 80 is taken. */
  port?: string | undefined;
  /** `aws`, or `--state s3`. */
  region?: string | undefined;
  /** `aws`, or `--state s3`: the bucket the state is kept in. The first write makes it. */
  stateBucket?: string | undefined;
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
  /** The logins that manage the gateway: they connect the team's apps and hold its board. */
  managers?: readonly string[] | undefined;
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
  ssh: ["email"],
  hetzner: ["account"],
  aws: ["region", "stateBucket", "hostedZone", "email"],
};

const FLAG: Partial<Record<keyof InitHostOptions, string>> = {
  hostedZone: "hosted-zone",
  sshUser: "ssh-user",
  instanceType: "instance-type",
  serverType: "server-type",
  stateBucket: "state-bucket",
  terraformOutput: "terraform-output",
};
const flag = (k: keyof InitHostOptions) => `--${FLAG[k] ?? k}`;

/** Where an `ssh` host's server is said: an address, or one output of a Terraform folder, or why neither is known. */
function serverOf(
  opts: InitHostOptions,
):
  | { folder: TerraformFolderFound; output: string }
  | { error: string }
  | undefined {
  const { address, terraform, terraformOutput } = opts;
  if (address !== undefined)
    return terraform !== undefined || terraformOutput !== undefined
      ? {
          error:
            "--address and --terraform are two ways to say where the server is: give one",
        }
      : undefined;
  const say = (f: TerraformFolderFound) =>
    `${f.dir} (${f.addresses.join(", ") || f.outputs.join(", ") || "no output"})`;
  let folder: TerraformFolderFound | undefined;
  if (terraform !== undefined) {
    folder = readTerraformFolder(path.resolve(terraform));
    if (!folder)
      return { error: `--terraform \`${terraform}\` holds no Terraform files` };
  } else {
    const found = terraformFoldersIn(opts.checkouts ?? []);
    if (found.length === 0)
      return {
        error:
          "--address is required for --profile ssh: the server's public address (or --terraform <folder>, the Terraform folder that declares it)",
      };
    if (found.length > 1)
      return {
        error: `say where the server is: --address <ip>, or --terraform <folder> with one of the Terraform folders here: ${found.map(say).join("; ")}`,
      };
    folder = found[0]!;
  }
  if (terraformOutput !== undefined)
    return folder.outputs.includes(terraformOutput)
      ? { folder, output: terraformOutput }
      : {
          error: `--terraform-output \`${terraformOutput}\` is not an output of ${say(folder)}`,
        };
  if (folder.addresses.length === 1)
    return { folder, output: folder.addresses[0]! };
  return {
    error: `say which output holds the server's address, with --terraform-output <name>: ${say(folder)}`,
  };
}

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
      "terraform",
      "terraformOutput",
      "region",
      "stateBucket",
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
      errors.push("--port belongs to --profile docker");
    if (!ZONE.test(zone))
      errors.push(
        "--zone is required: the DNS zone the names live in (`dev.example.com`)",
      );
  }
  for (const k of REQUIRED[profile])
    if (!opts[k])
      errors.push(`${flag(k)} is required for --profile ${profile}`);
  const server = profile === "ssh" ? serverOf(opts) : undefined;
  if (server && "error" in server) errors.push(server.error);
  const folder = server && "folder" in server ? server : undefined;
  if (profile !== "ssh" && !machine)
    for (const k of ["terraform", "terraformOutput"] as const)
      if (opts[k] !== undefined)
        errors.push(`${flag(k)} belongs to --profile ssh`);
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
  if (state === "s3" && !opts.stateBucket)
    errors.push("--state-bucket is required for --state s3");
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
  if (opts.managers?.length && !opts.gateway)
    errors.push("--managers belongs to --gateway");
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

  const text = renderTemplate(
    fs.readFileSync(path.join(HOST_TEMPLATE_DIR, `${profile}.yml.tpl`), "utf8"),
    {
      id,
      zone,
      app: `${id}-host`,
      email: opts.email,
      address: opts.address,
      terraform: folder ? "1" : undefined,
      noTerraform: folder ? undefined : "1",
      terraformDir: folder
        ? path
            .relative(path.dirname(file), folder.folder.dir)
            .split(path.sep)
            .join("/")
        : undefined,
      terraformOutput: folder?.output,
      sshUser: opts.sshUser ?? "root",
      region: opts.region,
      stateBucket: opts.stateBucket,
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
      managers: opts.managers?.length ? opts.managers.join(", ") : undefined,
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
    next: nextSteps(spec, profile, folder, opts.imageNamespace === undefined),
    spec,
  };
}

/** What is left for a person, derived from the spec that was written. */
function nextSteps(
  spec: HostSpec,
  profile: HostProfile,
  folder: { folder: TerraformFolderFound; output: string } | undefined,
  defaultNamespace: boolean,
): string[] {
  if (profile === "docker") return machineSteps(spec);
  const next: string[] = [];
  const home = spec.state.backend;
  if (home === "r2")
    next.push(
      "export REPLICATOR_STATE_TOKEN: a token of the account above that can read and write its object storage (it opens the state and the secret store)",
    );
  if (home === "s3" || profile === "aws")
    next.push(
      "have AWS credentials in the environment (a role or a profile) for the account and region above",
    );
  if (folder)
    next.push(
      `apply the Terraform folder if that is still to do: HQ runs \`${folder.folder.command} output\` in it, reads \`${folder.output}\` and applies nothing. What its state and providers sign in with goes under \`env\` or \`passEnv\` of \`terraform.infra\` in hosts/${spec.id}.yml`,
      ...(folder.folder.version === undefined
        ? [
            `pin the exact version of \`${folder.folder.command}\` in the folder (${folder.folder.command === "tofu" ? "`.opentofu-version`" : "`.terraform-version`"}): the deploy workflow installs that one`,
          ]
        : []),
    );
  next.push(
    `see which credentials are still needed, where each comes from and who acts: \`hq setup plan --host ${spec.id}\``,
  );
  if (spec.dns.provider === "manual")
    next.push(
      `create one wildcard record, \`*.${spec.dns.zones[0]}\`, pointing at the server (\`host up\` prints the exact record)`,
    );
  if (spec.gateway && !spec.gateway.defaultManagers)
    next.push(
      `name who may connect the team's apps: \`gateway.defaultManagers: [<GitHub login>]\` in hosts/${spec.id}.yml (\`--managers\` writes it)`,
    );
  next.push(
    `preview it: \`hq plan host ${spec.id}\` (nothing is changed)`,
    `create and configure it: \`hq host up --host ${spec.id}\``,
    spec.gateway
      ? "to give people containers on it, write the repositories' dev-container files and the fleet file (`hq init devcontainer`, `hq init fleet`), then `hq host up --host " +
          spec.id +
          ` --fleet ${FLEET_FILE}\``
      : "to give people containers on it, add a `gateway:` block (re-run with `--gateway`, or the quickstart) and a fleet file",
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
      `build the images on this machine (a few minutes, once per release): \`hq host images --host ${id}\``,
      `start the host: \`hq host up --host ${id}\``,
      `write the dev-container file of one public repository on the image the host builds (\`hq init devcontainer --dir ../<repo> --image ${baseImageRef(spec.image?.namespace)}\`), with \`customizations.orchestrator.repo.url\` set to it; the container runs what its \`Procfile.dev\` lists, and the default port's health path must answer HTTP 200`,
      `start the container: \`hq container provision --host ${id} --user <your GitHub login> --repo ${file}\`, then \`hq container shell\` with the same flags`,
      "nobody signs in to this host: for the sign-in and a pod from a fleet file, write a host file with `--gateway`",
    ];
  }
  if (servesOnTailnet(spec)) return tailnetSteps(spec);
  return [
    `see the two things still needed (the GitHub App and the broker secret): \`hq setup plan --host ${id}\``,
    `create the GitHub App: \`hq setup github-app --host ${id}\` prints a link you open on any device (a phone will do), then \`--sealed\` takes the sealed code the page shows`,
    `build the images on this machine (a few minutes, once per release): \`hq host images --host ${id}\``,
    `write the fleet file if there is none (\`hq init fleet\`), then start the host: \`hq host up --host ${id} --fleet ${FLEET_FILE}\``,
    `start your pod: \`hq container provision --host ${id} --user <your GitHub login> --repo ${FLEET_FILE}\`, then \`hq container shell\` with the same flags`,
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
    `in the tailnet's policy, let ${t.tag} be owned by the OAuth client and reached by the people who may sign in, then create the OAuth client (scopes \`auth_keys\` write, \`devices:core\` read) and store its id and secret: \`hq setup plan --host ${id}\` lists the names and the command for each`,
    `create the GitHub App: \`hq setup github-app --host ${id}\` prints a link you open on any device (a phone will do), then \`--sealed\` takes the sealed code the page shows`,
    `build the images on this machine (a few minutes, once per release): \`hq host images --host ${id}\``,
    `write the fleet file if there is none (\`hq init fleet\`), then start the host: \`hq host up --host ${id} --fleet ${FLEET_FILE}\``,
    `start your pod: \`hq container provision --host ${id} --user <your GitHub login> --repo ${FLEET_FILE}\``,
    `from a device on the tailnet open ${tailnetAppOrigin(host)} and sign in with GitHub; \`hq login --server https://${host}\` signs the command line in (nothing answers outside the tailnet)`,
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
