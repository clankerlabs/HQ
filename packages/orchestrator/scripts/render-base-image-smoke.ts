import { planPod } from "../src/plan/plan.ts";
import { buildPodModel, type PodModelInput } from "../src/pod/build.ts";
import { composeDocument } from "../src/runtime/compose/render.ts";
import { podPaths } from "../src/container/layout.ts";
import { acmeHost, memberFile, podRead } from "../test/helpers/pod-read.ts";

/**
 * What the engine gives a pod MEMBER to run with, as `docker run` arguments,
 * for a smoke that boots the base image:
 *
 *   node scripts/render-base-image-smoke.ts
 *
 * It plans a pod with one member, renders the pod's compose with the engine's
 * own model (`buildPodModel`) and compose renderer, and prints from the member's service one argument
 * per line: its capabilities (`cap_drop`, `cap_add`), its security options
 * and the two settings the entrypoint reads to match them (`FACTORY_SUDO`,
 * `FACTORY_TAILNET`). The smoke boots the member with exactly these, so the
 * list the engine renders is the list the smoke runs; nothing is copied by hand.
 * A member that renders without a capability list or without
 * `no-new-privileges` (the default posture, `pod.sudo: none`) is an error,
 * not an empty output.
 */
function main(): void {
  const hello = memberFile(3000, "web");
  const read = podRead([{ slug: "acme/hello", text: hello }], {
    pod: { default: "acme/hello" },
  });
  const spec = acmeHost();
  const pod = planPod(read, "alice", spec);
  const paths = podPaths(spec, pod.project);
  const members = pod.members.map((m) => {
    const r = read.repos.find((x) => x.slug === m.slug)!;
    if (r.kind !== "container" || r.devcontainer.status !== "resolved")
      throw new Error(`fixture member ${m.slug} did not resolve`);
    return {
      member: m,
      manifest: r.devcontainer.manifest,
      paths: paths.member(m.service),
      reservedNames: ["FACTORY_USER"],
    };
  });
  const input: PodModelInput = {
    pod,
    paths,
    members,
    netEnvNames: ["FACTORY_USER"],
  };
  const doc = composeDocument(buildPodModel(input)) as {
    services: Record<string, Record<string, unknown>>;
  };
  // `net`: the pod's one container that holds NET_ADMIN; its capability list and security options only.
  const net = process.argv[2] === "net";
  const service = net
    ? doc.services.net
    : doc.services[pod.members[0]!.service];
  if (!service)
    throw new Error(`the pod compose has no ${net ? "net" : "member"} service`);

  const capDrop = service.cap_drop as string[] | undefined;
  const capAdd = service.cap_add as string[] | undefined;
  const securityOpt = service.security_opt as string[] | undefined;
  const env = service.environment as Record<string, string> | undefined;
  if (!capDrop?.length || !capAdd?.length)
    throw new Error("the member renders without a capability list");
  if (!securityOpt?.includes("no-new-privileges:true"))
    throw new Error("the member renders without no-new-privileges");
  if (!net && (!env?.FACTORY_SUDO || !env.FACTORY_TAILNET))
    throw new Error(
      "the member renders without FACTORY_SUDO or FACTORY_TAILNET",
    );

  const args = [
    ...capDrop.map((c) => `--cap-drop=${c}`),
    ...capAdd.map((c) => `--cap-add=${c}`),
    ...securityOpt.map((o) => `--security-opt=${o}`),
    ...(net
      ? []
      : [
          `--env=FACTORY_SUDO=${env!.FACTORY_SUDO}`,
          `--env=FACTORY_TAILNET=${env!.FACTORY_TAILNET}`,
        ]),
  ];
  process.stdout.write(`${args.join("\n")}\n`);
}

main();
