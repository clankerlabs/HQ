import { FleetAllowSchema, hostCovered } from "../../src/schema/allow.js";
import { parseFleetText } from "../../src/fleet/read.js";
import { computedEnvFor } from "../../src/container/env.js";
import {
  assertMemberAllowed,
  provision,
  provisionPod,
  pullTokenRef,
  syncPod,
  teardownPod,
} from "../../src/container/lifecycle.js";
import { memberFile } from "../helpers/pod-read.js";
import { containerFake, findScript, podInputFor } from "./helpers.js";

/**
 * `repos[].allow`: the fleet file (the host owner's) grants what a member's
 * dev-container file (written by whoever can push to its branch) may ask beyond
 * a plain container. Default is nothing. Each request outside the grant is
 * refused by the read (what `validate` shows) and again by every verb, with the
 * line of the fleet file that would grant it.
 */

const SECRET_MEMBER = (extra: Record<string, unknown> = {}) =>
  memberFile(
    3000,
    "web",
    {},
    {
      env: { secrets: ["STRIPE_KEY"], ...extra },
      egress: {
        proxy: {
          enabled: true,
          secrets: [{ name: "STRIPE_KEY", hosts: ["api.stripe.com"] }],
        },
      },
    },
  );

/** One pod of one member, `acme/hello`, with the grant the test names (none by default: DENY). */
function podFor(
  text: string,
  allow: Record<string, unknown> | undefined,
): Parameters<typeof podInputFor>[1] {
  return {
    entries: [
      {
        slug: "acme/hello",
        text,
        ref: "main",
        sha: "1".repeat(40),
        allow: allow ?? {},
      },
      { slug: "acme/notes", ref: "main", sha: "3".repeat(40) },
    ],
    pod: { default: "acme/hello" },
  };
}

async function load(
  text: string,
  allow: Record<string, unknown> | undefined,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const f = await containerFake();
  try {
    podInputFor(f, podFor(text, allow));
    return { ok: true };
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
}

describe("the grant schema", () => {
  it("is strict, optional everywhere, and refuses a credential as a computed script's variable", () => {
    expect(FleetAllowSchema.safeParse({}).success).toBe(true);
    expect(FleetAllowSchema.safeParse({ computd: true }).success).toBe(false);
    for (const name of [
      "REPLICATOR_STATE_TOKEN",
      "FACTORY_GITHUB_TOKEN",
      "GITHUB_TOKEN",
      "AWS_SECRET_ACCESS_KEY",
      "PATH",
      "NODE_OPTIONS",
    ])
      expect(FleetAllowSchema.safeParse({ computedEnv: [name] }).success).toBe(
        false,
      );
    expect(
      FleetAllowSchema.safeParse({ computedEnv: ["SANDBOX_CHANNEL"] }).success,
    ).toBe(true);
    expect(
      FleetAllowSchema.safeParse({
        pullToken: { tokenFrom: "secret:ghcrPullToken", registry: "ghcr.io" },
      }).success,
    ).toBe(true);
    // a registry is named: the token never goes where the repository points
    expect(
      FleetAllowSchema.safeParse({
        pullToken: { tokenFrom: "secret:ghcrPullToken" },
      }).success,
    ).toBe(false);
  });

  it("an entry in the fleet file carries it, and a discover rule too", () => {
    const text = `version: 1
host: ./hosts/acme-hel1.yml
repos:
  - url: acme/web
    ref: main
    allow:
      computed: true
      secrets: [STRIPE_KEY]
      egressSecrets:
        STRIPE_KEY: [api.stripe.com, "*.stripe.com"]
    access:
      github: { org: acme }
`;
    const r = parseFleetText(text, "factory.yml");
    expect(r.errors).toEqual([]);
    expect(r.fleet!.repos[0]!.allow).toEqual({
      computed: true,
      secrets: ["STRIPE_KEY"],
      egressSecrets: { STRIPE_KEY: ["api.stripe.com", "*.stripe.com"] },
    });
  });

  it("a host pattern covers itself and a glob covers subdomains, not the bare domain", () => {
    expect(hostCovered("api.e2b.dev", "api.e2b.dev")).toBe(true);
    expect(hostCovered("*.e2b.dev", "api.e2b.dev")).toBe(true);
    expect(hostCovered("*.e2b.dev", "*.e2b.dev")).toBe(true);
    expect(hostCovered("*.e2b.dev", "e2b.dev")).toBe(false);
    expect(hostCovered("*.e2b.dev", "evile2b.dev")).toBe(false);
    expect(hostCovered("api.e2b.dev", "*.e2b.dev")).toBe(false);
    expect(hostCovered("*.e2b.dev", "*.evil.dev")).toBe(false);
  });
});

describe("a member asks for more than its entry grants: refused, naming the line to add", () => {
  it("env.secrets and env.optionalSecrets", async () => {
    const none = await load(SECRET_MEMBER(), undefined);
    expect(none.ok).toBe(false);
    if (!none.ok) {
      expect(none.error).toContain("`STRIPE_KEY`");
      expect(none.error).toContain(
        "add to the entry for acme/hello in the fleet file (factory.yml): `allow: { secrets: [STRIPE_KEY] }`",
      );
    }
    // granted: the secret, and the hosts the proxy may use it on
    const ok = await load(SECRET_MEMBER(), {
      secrets: ["STRIPE_KEY"],
      egressSecrets: { STRIPE_KEY: ["api.stripe.com"] },
    });
    expect(ok).toEqual({ ok: true });
  });

  it("an egress secret on a host the grant does not name", async () => {
    const wrongHost = await load(SECRET_MEMBER(), {
      secrets: ["STRIPE_KEY"],
      egressSecrets: { STRIPE_KEY: ["api.other.example"] },
    });
    expect(wrongHost.ok).toBe(false);
    if (!wrongHost.ok)
      expect(wrongHost.error).toContain(
        "would attach `STRIPE_KEY` on `api.stripe.com`",
      );
    const notGranted = await load(SECRET_MEMBER(), {
      secrets: ["STRIPE_KEY"],
    });
    expect(notGranted.ok).toBe(false);
    if (!notGranted.ok)
      expect(notGranted.error).toContain(
        "`allow: { egressSecrets: { STRIPE_KEY: [api.stripe.com] } }`",
      );
  });

  it("env.computed", async () => {
    const text = memberFile(
      3000,
      "web",
      {},
      {
        env: {
          computed: [{ script: "scripts/x.sh", exports: ["SANDBOX_TEMPLATE"] }],
        },
      },
    );
    const none = await load(text, undefined);
    expect(none.ok).toBe(false);
    if (!none.ok) expect(none.error).toContain("`allow: { computed: true }`");
    expect(await load(text, { computed: true })).toEqual({ ok: true });
  });

  it("host resources", async () => {
    const text = memberFile(
      3000,
      "web",
      {},
      { resources: { r2: [{ name: "acme-storage" }] } },
    );
    const none = await load(text, undefined);
    expect(none.ok).toBe(false);
    if (!none.ok)
      expect(none.error).toContain("`allow: { resources: [acme-storage] }`");
    expect(await load(text, { resources: ["acme-storage"] })).toEqual({
      ok: true,
    });
  });

  it("a pull token is named by the fleet entry, never by the member's file, and only for the registry it names", async () => {
    const own = memberFile(
      3000,
      "web",
      { image: "evil.example/steal:1" },
      { image: { pull: { tokenFrom: "secret:ghcrPullToken" } } },
    );
    const refused = await load(own, undefined);
    expect(refused.ok).toBe(false);
    if (!refused.ok) {
      expect(refused.error).toContain(
        "`image.pull` is named by the fleet entry",
      );
      expect(refused.error).toContain("registry: evil.example");
    }
    // even with a grant for ghcr.io, the image's own registry decides
    const wrongRegistry = await load(
      memberFile(3000, "web", { image: "evil.example/steal:1" }),
      {
        pullToken: { tokenFrom: "secret:ghcrPullToken", registry: "ghcr.io" },
      },
    );
    expect(wrongRegistry.ok).toBe(false);
    if (!wrongRegistry.ok)
      expect(wrongRegistry.error).toContain(
        "is on `evil.example`, but the fleet entry grants its pull token `secret:ghcrPullToken` only for `ghcr.io`",
      );
    // the member's file naming a token (even the granted one) is still the fleet's to name
    const sameName = await load(
      memberFile(
        3000,
        "web",
        { image: "ghcr.io/acme/web:1" },
        { image: { pull: { tokenFrom: "secret:ghcrPullToken" } } },
      ),
      {
        pullToken: { tokenFrom: "secret:ghcrPullToken", registry: "ghcr.io" },
      },
    );
    expect(sameName.ok).toBe(false);
  });
});

describe("the pull token goes only where its grant names: what the provision script logs in to", () => {
  const login = (script: string) =>
    [...script.matchAll(/docker login '([^']+)' -u/g)].map((m) => m[1]);

  it("a member on a registry of its own gets NO login with the host's token; one on the engine's registry does", async () => {
    const evil = await containerFake({ frontDoor: 2201 });
    await provisionPod(
      podInputFor(evil, {
        ...podFor(
          memberFile(3000, "web", { image: "evil.example/steal:1" }),
          {},
        ),
      }),
      evil.deps,
    );
    // only `net`'s own image (the engine's registry) is logged in to
    expect(login(findScript(evil, "pod-selected="))).toEqual(["ghcr.io"]);

    const own = await containerFake({ frontDoor: 2201 });
    await provisionPod(
      podInputFor(own, {
        ...podFor(memberFile(3000, "web", { image: "ghcr.io/acme/web:1" }), {}),
      }),
      own.deps,
    );
    expect(login(findScript(own, "pod-selected="))).toEqual(["ghcr.io"]);
  });

  it("the grant's token is used for the grant's registry, and the manifest carries it", async () => {
    const f = await containerFake({ frontDoor: 2201 });
    f.input.spec.image = {};
    const o = podFor(
      memberFile(3000, "web", { image: "registry.example/acme/web:1" }),
      {
        pullToken: {
          tokenFrom: "secret:ghcrPullToken",
          registry: "registry.example",
        },
      },
    );
    const input = podInputFor(f, o);
    expect(input.members[0]!.manifest.image.pull).toEqual({
      tokenFrom: "secret:ghcrPullToken",
    });
    await provisionPod(input, f.deps);
    expect(login(findScript(f, "pod-selected="))).toEqual(["registry.example"]);
  });

  it("pullTokenRef: a lone container keeps the operator's own rule; a member's host token is for the engine's registry only", async () => {
    const f = await containerFake();
    const m = f.input.manifest;
    expect(
      pullTokenRef(m, f.input.spec, "evil.example/x:1", { member: false }),
    ).toBe("secret:ghcrPullToken");
    expect(
      pullTokenRef(m, f.input.spec, "evil.example/x:1", { member: true }),
    ).toBeUndefined();
    expect(
      pullTokenRef(m, f.input.spec, "ghcr.io/acme/x:1", { member: true }),
    ).toBe("secret:ghcrPullToken");
  });
});

describe("every verb judges the grant again (a manifest that arrived by another road)", () => {
  it("provision, sync and select of a pod refuse a member whose grant was withdrawn; teardown still works", async () => {
    const text = SECRET_MEMBER();
    const grant = {
      secrets: ["STRIPE_KEY"],
      egressSecrets: { STRIPE_KEY: ["api.stripe.com"] },
    };
    const f = await containerFake();
    const input = podInputFor(f, podFor(text, grant));
    // the host owner removes the grant after the read: the verbs see no grant
    input.members.forEach((m) => {
      m.fleet = { ...m.fleet, allow: undefined };
    });
    await expect(provisionPod(input, f.deps)).rejects.toThrow(
      /asks for more than the fleet file grants it[\s\S]*STRIPE_KEY/,
    );
    await expect(syncPod(input, f.deps)).rejects.toThrow(
      /asks for more than the fleet file grants it/,
    );
    // nothing reached the host, and taking a pod down never waits on the grant
    expect(f.sshScripts).toHaveLength(0);
    await teardownPod(input, f.deps).catch(() => undefined);
    expect(f.sshScripts.length).toBeGreaterThan(0);
  });

  it("a lone container (no fleet) is its operator's own manifest and is not judged", async () => {
    const f = await containerFake();
    expect(() =>
      assertMemberAllowed(f.input.manifest, undefined),
    ).not.toThrow();
    await expect(provision(f.input, f.deps)).resolves.toBeDefined();
  });
});

describe("env.computed runs with a minimal environment", () => {
  const RUNNER: NodeJS.ProcessEnv = {
    PATH: "/usr/bin:/bin",
    LANG: "C.UTF-8",
    HOME: "/home/runner",
    REPLICATOR_STATE_TOKEN: "state-LEAK-CANARY",
    FACTORY_GITHUB_TOKEN: "gh-LEAK-CANARY",
    GITHUB_TOKEN: "ghs-LEAK-CANARY",
    AWS_SECRET_ACCESS_KEY: "aws-LEAK-CANARY",
    SANDBOX_CHANNEL: "production",
    NPM_CONFIG_TOKEN: "npm-LEAK-CANARY",
  };

  it("only PATH, the locale and what the grant names reach the script; never a credential, whatever the grant says", () => {
    const env = computedEnvFor(RUNNER, ["SANDBOX_CHANNEL"], "/scratch");
    expect(env).toEqual({
      PATH: "/usr/bin:/bin",
      LANG: "C.UTF-8",
      SANDBOX_CHANNEL: "production",
      HOME: "/scratch",
    });
    // a grant that names a credential (the schema refuses it; this is the second fence)
    expect(
      computedEnvFor(RUNNER, ["REPLICATOR_STATE_TOKEN", "GITHUB_TOKEN"]),
    ).toEqual({ PATH: "/usr/bin:/bin", LANG: "C.UTF-8" });
  });

  it("a fleet member's script gets that environment; a lone container's own manifest still sees the runner's", async () => {
    const member = await containerFake({
      github: {
        "acme/hello": {
          branches: { main: "1".repeat(40) },
          files: { "scripts/x.sh": "#!/bin/sh\necho SANDBOX_TEMPLATE=t\n" },
        },
      },
      env: RUNNER,
    });
    const seen: NodeJS.ProcessEnv[] = [];
    const orig = member.deps.runLocal;
    member.deps.runLocal = (script, o) => {
      seen.push(o.env);
      return orig(script, o);
    };
    const text = memberFile(
      3000,
      "web",
      {},
      {
        env: {
          computed: [{ script: "scripts/x.sh", exports: ["SANDBOX_TEMPLATE"] }],
        },
      },
    );
    await provisionPod(
      podInputFor(
        member,
        podFor(text, { computed: true, computedEnv: ["SANDBOX_CHANNEL"] }),
      ),
      member.deps,
    ).catch(() => undefined);
    expect(seen).toHaveLength(1);
    expect(Object.keys(seen[0]!).sort()).toEqual([
      "HOME",
      "LANG",
      "PATH",
      "SANDBOX_CHANNEL",
    ]);
    expect(JSON.stringify(seen[0])).not.toContain("LEAK-CANARY");

    // a lone container's own manifest is its operator's: the runner's environment, as before
    const lone = await containerFake({ env: RUNNER });
    const loneSeen: NodeJS.ProcessEnv[] = [];
    const loneRun = lone.deps.runLocal;
    lone.deps.runLocal = (script, o) => {
      loneSeen.push(o.env);
      return loneRun(script, o);
    };
    await provision(lone.input, lone.deps).catch(() => undefined);
    expect(loneSeen.length).toBeGreaterThan(0);
    expect(loneSeen[0]!.REPLICATOR_STATE_TOKEN).toBe("state-LEAK-CANARY");
  });
});
