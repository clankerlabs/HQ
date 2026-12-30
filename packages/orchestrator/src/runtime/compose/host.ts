import { createHash } from "node:crypto";
import * as command from "@pulumi/command";
import * as docker from "@pulumi/docker";
import * as pulumi from "@pulumi/pulumi";
import {
  FRONT_LABEL,
  TRAEFIK_CONTAINER,
} from "../../container/front-network.js";
import { JOIN_NETWORK } from "./engine.js";
import type { ComposeHostFacts } from "./host-spec.js";
import { HOST_NETWORK } from "./names.js";

/**
 * Capabilities as Docker reports them back (`CAP_NET_ADMIN`, in order): the stage reads each container
 * back before a preview, so a name said any other way would replace the container on every apply.
 * `ALL` stays `ALL`.
 */
export function capabilityNames(names: readonly string[]): string[] {
  return [
    ...new Set(
      names.map((n) => {
        const up = n.toUpperCase();
        return up === "ALL" || up.startsWith("CAP_") ? up : `CAP_${up}`;
      }),
    ),
  ].sort();
}

/**
 * THE HOST'S STACK, on a host whose runtime is declared as stage resources (`host-spec.ts`): what `host up`
 * used to start with a shell script and `docker compose`, as resources of the host's own stage, with
 * the diff, the state and the removal every other resource of the host has.
 *
 *   - `traefik.yml`, Traefik's static file, and the `dynamic/` folder the routes are written to: a
 *     Command resource that writes the file again only when its text changes, and removes it with the
 *     stage;
 *   - `traefik-public`, the network Traefik and the gateway share;
 *   - `traefik`, the container, with the same hardening as the compose file it replaces: published on
 *     the address the machine allows (the loopback on this machine), every capability dropped but the
 *     one that binds :80, a read-only root, no new privileges, a memory ceiling, and a process ceiling
 *     (`traefik-pids`: Docker's API takes it as an update, which the provider does not declare);
 *   - `traefik-joins`: a Traefik that was created again has lost the front network of every pod, so it
 *     joins each again (a pod's stage joins it once, when the pod is made);
 *   - `gateway-service`, on a host whose converge still starts the gateway: nothing on create, and its
 *     compose project stopped when the stage is removed, so `host down` leaves nothing running.
 *
 * The logical names are the Docker names, so a preview of `host down` names what it removes.
 */
/** Docker's process ceiling, as an update of a container the provider made (it declares none). */
export function pidsLimitCommand(
  name: string,
  container: docker.Container,
  pids: number,
  opts: pulumi.CustomResourceOptions = {},
): command.local.Command {
  return new command.local.Command(
    name,
    {
      create: `docker update --pids-limit ${pids} "$CONTAINER" >/dev/null`,
      environment: { CONTAINER: container.name },
      triggers: [container.id, pids],
    },
    { ...opts, dependsOn: [container] },
  );
}

const sha256 = (text: string): string =>
  createHash("sha256").update(text).digest("hex");

/** The host's own resources; returns the Traefik container. */
export function declareComposeHost(
  facts: ComposeHostFacts,
): docker.Container | undefined {
  if (!facts.declared) return undefined;
  const files = new command.local.Command("traefik.yml", {
    create:
      'set -eu; mkdir -p "$DIR/dynamic"; cat > "$DIR/traefik.yml.next"; mv -f "$DIR/traefik.yml.next" "$DIR/traefik.yml"',
    update:
      'set -eu; mkdir -p "$DIR/dynamic"; cat > "$DIR/traefik.yml.next"; mv -f "$DIR/traefik.yml.next" "$DIR/traefik.yml"',
    delete: 'rm -f "$DIR/traefik.yml"',
    environment: { DIR: facts.hostDir },
    stdin: facts.traefikYml,
  });
  const network = new docker.Network(HOST_NETWORK, {
    name: HOST_NETWORK,
    labels: [{ label: "hq.host", value: facts.id }],
  });
  const image = new docker.RemoteImage("traefik-image", {
    name: facts.traefikImage,
    keepLocally: true,
  });
  const traefik = new docker.Container(
    TRAEFIK_CONTAINER,
    {
      name: TRAEFIK_CONTAINER,
      image: image.imageId,
      restart: "unless-stopped",
      mustRun: true,
      ports: [{ internal: 80, external: facts.web.port, ip: facts.web.ip }],
      networksAdvanced: [{ name: network.name }],
      capabilities: {
        drops: ["ALL"],
        adds: capabilityNames(["NET_BIND_SERVICE"]),
      },
      securityOpts: ["no-new-privileges:true"],
      readOnly: true,
      tmpfs: { "/tmp": "" },
      memory: 512,
      memorySwap: 512,
      volumes: [
        {
          hostPath: `${facts.hostDir}/traefik.yml`,
          containerPath: "/etc/traefik/traefik.yml",
          readOnly: true,
        },
        {
          hostPath: `${facts.hostDir}/dynamic`,
          containerPath: "/etc/traefik/dynamic",
          readOnly: true,
        },
      ],
      // A changed static file is a new container: Traefik reads it once, at start.
      labels: [
        { label: "hq.host", value: facts.id },
        { label: "hq.config-sha256", value: sha256(facts.traefikYml) },
      ],
    },
    { dependsOn: [files] },
  );
  pidsLimitCommand("traefik-pids", traefik, 512);
  new command.local.Command(
    "traefik-joins",
    {
      create: [
        "set -eu",
        `joined=" $(docker inspect -f '{{range $k, $v := .NetworkSettings.Networks}}{{$k}} {{end}}' "$TRAEFIK") "`,
        `for n in $(docker network ls --filter label=${FRONT_LABEL}=1 --format '{{.Name}}'); do`,
        `  case "$joined" in *" $n "*) ;; *) ${JOIN_NETWORK} "$n" "$TRAEFIK" ;; esac`,
        "done",
      ].join("\n"),
      environment: { TRAEFIK: traefik.name },
      triggers: [traefik.id],
    },
    { dependsOn: [traefik] },
  );
  if (facts.gatewayProject)
    new command.local.Command(
      "gateway-service",
      {
        create: "true",
        delete: `docker compose -p ${facts.gatewayProject} down --remove-orphans`,
      },
      { dependsOn: [network] },
    );
  return traefik;
}
