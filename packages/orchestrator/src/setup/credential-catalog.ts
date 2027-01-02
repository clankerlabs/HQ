import type { HostSpec } from "../schema/host.ts";
import { sshSettings } from "../schema/host.ts";
import { secretName } from "../schema/refs.ts";
import { machineProvider } from "../providers/machine/index.ts";

/**
 * HOW each credential a host reads is obtained, and by whom. The SET of names
 * a host needs is never listed here: it comes from `requiredSecrets(spec)`
 * (`schema/preflight.ts`). This file only adds the "how", and it finds each
 * name by the spec FIELD that references it (the ssh key refs, the gateway
 * block, `dns.tokenFrom`, …), never by a hard-coded name, so a spec that
 * points a field at another stored name is classified the same way.
 *
 * A name no field accounts for is `console` with a generic line: the plan
 * still lists it, and the setup-plan test fails for every profile the
 * engine writes, so a new credential cannot ship without a row.
 */
export type Method =
  /** The engine creates it on its own (`host up` mints the root key; `secrets rotate` mints a gateway key). */
  | "engine"
  /** One approval in the user's browser, on any device (`setup github-app`). */
  | "github-app"
  /** A key pair made here and installed on the user's server. */
  | "ssh-keypair"
  /** A token the user creates in the vendor's own console. */
  | "console";

export interface Credential {
  name: string;
  method: Method;
  /** What it is, in plain words. */
  what: string;
  /** What to do, with the exact command where there is one. A value never appears here. */
  how: string;
  /** For `console`: the permissions the token needs, and no more. */
  scope?: string;
}

/**
 * How to store every value created in a vendor's console with nothing but a phone, in one line: the host
 * workflow's `secrets-inbox-open` makes one link with a field for each missing name, the page seals them in
 * the browser, and `secrets-inbox-accept` stores them. Names only; no value is ever in the line.
 */
export function phoneRoute(host: string): string {
  return `No terminal? Run the host workflow with the action \`secrets-inbox-open\` for host ${host} (leave \`secret_name\` empty): its summary has one link with a field for each of these. Fill them in, tap Seal and Copy, then run \`secrets-inbox-accept\` with the sealed text as \`sealed\`.`;
}

const GENERIC =
  "a credential the host spec names: create it where its vendor issues them, then `hq secrets set <name> --host <id>`";

/** Every classification, keyed by stored name. Later rows never override earlier ones. */
function credentialRows(spec: HostSpec): Map<string, Credential> {
  const rows = new Map<string, Credential>();
  const id = spec.id;
  const put = (ref: string | undefined, c: Omit<Credential, "name">) => {
    if (!ref) return;
    const name = secretName(ref);
    if (!rows.has(name)) rows.set(name, { name, ...c });
  };

  // The root login of the host.
  const keys = [sshSettings(spec).privateKey, sshSettings(spec).publicKey];
  if (spec.transport.provider !== "ssh") {
    // This machine (transport/local.ts): no login, so no key pair.
  } else if (machineProvider(spec).createsServer) {
    for (const ref of keys)
      put(ref, {
        method: "engine",
        what: "the key the engine logs in to the host with",
        how: "nothing to do: `host up` creates the key pair and stores it",
      });
  } else {
    const [priv, pub] = keys.map((r) => secretName(r));
    put(keys[0], {
      method: "ssh-keypair",
      what: "the private key the engine logs in to your server with",
      how: `\`ssh-keygen -t ed25519 -N "" -f orchestrator-key\`, then \`hq secrets set ${priv} --host ${id} < orchestrator-key\``,
    });
    put(keys[1], {
      method: "ssh-keypair",
      what: "the public half of that key",
      how: `add \`orchestrator-key.pub\` to \`authorized_keys\` of \`${machineProvider(spec).sshUser(spec)}\` on the server, then \`hq secrets set ${pub} --host ${id} < orchestrator-key.pub\`; delete both key files afterwards`,
    });
  }

  // The sign-in service: one approval creates four values, a command mints the rest.
  if (spec.gateway) {
    const viaApp = (what: string): Omit<Credential, "name"> => ({
      method: "github-app",
      what,
      how: `\`hq setup github-app --host ${id} [--org <organisation>]\`: prints a link you open on any device and approve, then \`--sealed\` with the sealed code the page shows stores it (from CI: the host workflow's \`setup-github-app\` with \`app_purpose\` signin)`,
    });
    put(spec.gateway.appFrom.appId, viaApp("the id of the host's GitHub App"));
    put(
      spec.gateway.appFrom.privateKey,
      viaApp("the GitHub App's private key"),
    );
    if (!spec.gateway.remote) {
      put(
        spec.gateway.githubClientIdFrom,
        viaApp("the GitHub App's sign-in client id"),
      );
      put(
        spec.gateway.githubClientSecretFrom,
        viaApp("the GitHub App's sign-in client secret"),
      );
    }
    put(spec.gateway.brokerSecretFrom, {
      method: "engine",
      what: "the key every pod's capability is signed with",
      how: `\`hq secrets rotate GATEWAY_BROKER_SECRET --host ${id} --yes\` mints it; nothing is printed`,
    });
    // Written by the engine alone, and only during an overlap: the setup plan never lists it (setup/plan.ts).
    if (!spec.gateway.remote)
      put(spec.gateway.brokerSecretPreviousFrom, {
        method: "engine",
        what: "the broker key before its last rotation, kept while an overlap is open (optional)",
        how: `\`hq secrets rotate GATEWAY_BROKER_SECRET --host ${id} --overlap\` writes it and \`--finish\` removes it; never stored by hand`,
      });
    if (!spec.gateway.remote)
      put(spec.gateway.connectKeyFrom, {
        method: "engine",
        what: "the key connected credentials are encrypted under (optional)",
        how: `\`hq secrets rotate GATEWAY_CONNECT_KEY --host ${id} --yes\` mints it, and \`hq host up\` does for a host with \`gateway.tools\`; leave it out and Connect stays off`,
      });
    put(spec.gateway.tools?.secretFrom, {
      method: "engine",
      what: "the secret the gateway and its tools server share",
      how: "`hq host up` makes it; nothing is printed",
    });
    if (!spec.gateway.remote)
      put(spec.gateway.edgeSecretFrom, {
        method: "engine",
        what: "the secret the app's worker signs the visitor's address with on web sign-in (optional)",
        how: `\`hq secrets rotate GATEWAY_EDGE_SECRET --host ${id} --yes\` mints it; give the same value to the app's Pages project as GATEWAY_EDGE_SECRET; leave it out and every web sign-in shares one limit`,
      });
  }

  put(spec.gateway?.checkCache?.tokenFrom, {
    method: "console",
    what: "the key of the check cache, which your pipeline and your sandboxes send",
    how: "make it yourself (`openssl rand -hex 32`), and give the same value to the pipeline and the sandboxes (docs/check-cache.md)",
  });

  put(spec.image?.pull?.tokenFrom, {
    method: "console",
    what: "a registry read token: the host pulls the engine's private images with it",
    how: "create a GitHub token in the account that was given access, then store it from a private file (`hq secrets import`)",
    scope: "`read:packages`",
  });

  put(spec.machine.hetzner?.tokenFrom, {
    method: "console",
    what: "the server cloud's API token: it creates the server, firewall and ssh key",
    how: "in the cloud's console, open the project, then Security, API tokens, and create one",
    scope: "read and write on that one project",
  });
  const aws = spec.machine.aws?.credentialsFrom;
  put(aws?.accessKeyId, {
    method: "console",
    what: "an access key id for the AWS account (only when the environment's own credentials are not used)",
    how: "create a user for the engine in IAM and an access key for it",
    scope:
      "the instance, security group, address and hosted-zone actions the plan lists",
  });
  put(aws?.secretAccessKey, {
    method: "console",
    what: "that access key's secret",
    how: "shown once when the access key is created",
  });

  const edge: Omit<Credential, "name"> = {
    method: "console",
    what: "the edge account's API token: it writes DNS records and creates the tunnel",
    how: "in the edge account, open My Profile, API Tokens, Create Token; the same token opens the state when the state lives in that account (`REPLICATOR_STATE_TOKEN`)",
    scope:
      "Account: Cloudflare Tunnel Edit; Zone: DNS Edit on the host's zone; Account: Workers R2 Storage Edit when the state or a bucket lives there",
  };
  // These fields hold a default name even for a provider that never reads
  // them: a row for a name the host does not need is simply never shown.
  put(spec.dns.tokenFrom, edge);
  put(spec.ingress.tokenFrom, edge);

  // A tailnet in front of this machine (`ingress.tailnet`) holds its own client: it
  // mints the gateway device's key and lists the devices, nothing more.
  const ts = spec.access.tailscale ?? spec.ingress.tailnet;
  put(ts?.oauthFrom.clientId, {
    method: "console",
    what: "the private network's OAuth client id",
    how: "define the host's tag under `tagOwners` in the network policy, then create an OAuth client in the network's admin console",
    scope:
      "auth keys: write, restricted to that tag; devices: read when the client serves a tailnet ingress",
  });
  put(ts?.oauthFrom.clientSecret, {
    method: "console",
    what: "that OAuth client's secret",
    how: "shown once when the client is created",
  });

  return rows;
}

/** The row for one name; a name no field accounts for gets the generic one. */
export function credentialFor(spec: HostSpec, name: string): Credential {
  return (
    credentialRows(spec).get(name) ?? {
      name,
      method: "console",
      what: "a credential the host spec reads",
      how: GENERIC.replace("<name>", name).replace("<id>", spec.id),
    }
  );
}
