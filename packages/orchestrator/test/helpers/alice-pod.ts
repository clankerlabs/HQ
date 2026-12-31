import { planPod, type PodPlan } from "../../src/plan/plan.ts";
import { podPaths } from "../../src/container/layout.ts";
import type { PodModelInput } from "../../src/pod/build.ts";
import { acmeHost, memberFile, podRead } from "./pod-read.ts";

/**
 * A two-member + one-workspace pod for alice: `hello` (3000,
 * the apex, a container-local Redis with the REST proxy, a private 9229),
 * `other` (4321 the apex + a public `docs` port on its own name), and the
 * `notes` workspace clone. Every member's compose input carries the
 * reserved names a real provision would write to its `compose.env`.
 */
export function alicePod(
  opts: {
    workspace?: boolean;
    /** `pod.siblings` (default true). */
    siblings?: boolean;
    /** `repos[].pod.sibling` for acme/other (default true). */
    otherSibling?: boolean;
    /** More of the fleet's `pod:` block (`limits`, `sudo`, `tailnet`). */
    pod?: Record<string, unknown>;
  } = {},
): {
  pod: PodPlan;
  input: PodModelInput;
} {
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
      ports: { web: { public: true, default: true, health: "/healthz" } },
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
        site: { public: true, default: true },
        docs: { public: true },
      },
    },
  );
  const read = podRead(
    [
      { slug: "acme/hello", text: hello },
      { slug: "acme/other", text: other, sibling: opts.otherSibling ?? true },
      ...(opts.workspace === false ? [] : [{ slug: "acme/notes" }]),
    ],
    {
      pod: {
        default: "acme/other",
        ...(opts.siblings === undefined ? {} : { siblings: opts.siblings }),
        ...(opts.pod ?? {}),
      },
    },
  );
  const spec = acmeHost();
  const pod = planPod(read, "alice", spec);
  const paths = podPaths(spec, pod.project);
  const input: PodModelInput = {
    pod,
    paths,
    netEnvNames: ["FACTORY_USER"],
    members: pod.members.map((m) => {
      const r = read.repos.find((x) => x.slug === m.slug)!;
      if (r.kind !== "container" || r.devcontainer.status !== "resolved")
        throw new Error(`fixture member ${m.slug} did not resolve`);
      return {
        member: m,
        manifest: r.devcontainer.manifest,
        paths: paths.member(m.service),
        reservedNames: [
          "FACTORY_USER",
          "FACTORY_BROKER_SECRET",
          "FACTORY_POD_ROLE",
          "FACTORY_POD_FILE",
          "FACTORY_SSH_PORT",
        ],
      };
    }),
  };
  return { pod, input };
}
