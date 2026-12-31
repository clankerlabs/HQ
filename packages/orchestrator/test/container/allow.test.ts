import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { FleetAllowSchema, hostCovered } from "../../src/schema/allow.ts";
import { parseFleetText } from "../../src/fleet/read.ts";
import { computedEnvFor } from "../../src/container/env.ts";
import { assertMemberAllowed } from "../../src/container/container-input.ts";
import { provision } from "../../src/container/single-container.ts";
import { provisionPod } from "../../src/container/pod-provision.ts";
import { pullTokenRef } from "../../src/container/secrets.ts";
import { syncPod } from "../../src/container/pod-sync.ts";
import { teardownPod } from "../../src/container/pod-teardown.ts";
import { memberFile } from "../helpers/pod-read.ts";
import { containerFake, findScript, podInputFor } from "./helpers.ts";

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
    assert.equal(FleetAllowSchema.safeParse({}).success, true);
    assert.equal(FleetAllowSchema.safeParse({ computd: true }).success, false);
    for (const name of [
      "REPLICATOR_STATE_TOKEN",
      "FACTORY_GITHUB_TOKEN",
      "GITHUB_TOKEN",
      "AWS_SECRET_ACCESS_KEY",
      "PATH",
      "NODE_OPTIONS",
    ])
      assert.equal(
        FleetAllowSchema.safeParse({ computedEnv: [name] }).success,
        false,
      );
    assert.equal(
      FleetAllowSchema.safeParse({ computedEnv: ["SANDBOX_CHANNEL"] }).success,
      true,
    );
    assert.equal(
      FleetAllowSchema.safeParse({
        pullToken: { tokenFrom: "secret:ghcrPullToken", registry: "ghcr.io" },
      }).success,
      true,
    );
    // a registry is named: the token never goes where the repository points
    assert.equal(
      FleetAllowSchema.safeParse({
        pullToken: { tokenFrom: "secret:ghcrPullToken" },
      }).success,
      false,
    );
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
    assert.deepEqual(r.errors, []);
    assert.deepEqual(r.fleet!.repos[0]!.allow, {
      computed: true,
      secrets: ["STRIPE_KEY"],
      egressSecrets: { STRIPE_KEY: ["api.stripe.com", "*.stripe.com"] },
    });
  });

  it("a host pattern covers itself and a glob covers subdomains, not the bare domain", () => {
    assert.equal(hostCovered("api.e2b.dev", "api.e2b.dev"), true);
    assert.equal(hostCovered("*.e2b.dev", "api.e2b.dev"), true);
    assert.equal(hostCovered("*.e2b.dev", "*.e2b.dev"), true);
    assert.equal(hostCovered("*.e2b.dev", "e2b.dev"), false);
    assert.equal(hostCovered("*.e2b.dev", "evile2b.dev"), false);
    assert.equal(hostCovered("api.e2b.dev", "*.e2b.dev"), false);
    assert.equal(hostCovered("*.e2b.dev", "*.evil.dev"), false);
  });
});

describe("a member asks for more than its entry grants: refused, naming the line to add", () => {
  it("env.secrets and env.optionalSecrets", async () => {
    const none = await load(SECRET_MEMBER(), undefined);
    assert.equal(none.ok, false);
    if (!none.ok) {
      assert.ok(none.error.includes("`STRIPE_KEY`"), none.error);
      assert.ok(
        none.error.includes(
          "add to the entry for acme/hello in the fleet file (factory.yml): `allow: { secrets: [STRIPE_KEY] }`",
        ),
        none.error,
      );
    }
    // granted: the secret, and the hosts the proxy may use it on
    const ok = await load(SECRET_MEMBER(), {
      secrets: ["STRIPE_KEY"],
      egressSecrets: { STRIPE_KEY: ["api.stripe.com"] },
    });
    assert.deepEqual(ok, { ok: true });
  });

  it("an egress secret on a host the grant does not name", async () => {
    const wrongHost = await load(SECRET_MEMBER(), {
      secrets: ["STRIPE_KEY"],
      egressSecrets: { STRIPE_KEY: ["api.other.example"] },
    });
    assert.equal(wrongHost.ok, false);
    if (!wrongHost.ok)
      assert.ok(
        wrongHost.error.includes(
          "would attach `STRIPE_KEY` on `api.stripe.com`",
        ),
        wrongHost.error,
      );
    const notGranted = await load(SECRET_MEMBER(), {
      secrets: ["STRIPE_KEY"],
    });
    assert.equal(notGranted.ok, false);
    if (!notGranted.ok)
      assert.ok(
        notGranted.error.includes(
          "`allow: { egressSecrets: { STRIPE_KEY: [api.stripe.com] } }`",
        ),
        notGranted.error,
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
    assert.equal(none.ok, false);
    if (!none.ok)
      assert.ok(none.error.includes("`allow: { computed: true }`"), none.error);
    assert.deepEqual(await load(text, { computed: true }), { ok: true });
  });

  it("host resources", async () => {
    const text = memberFile(
      3000,
      "web",
      {},
      { resources: { r2: [{ name: "acme-storage" }] } },
    );
    const none = await load(text, undefined);
    assert.equal(none.ok, false);
    if (!none.ok)
      assert.ok(
        none.error.includes("`allow: { resources: [acme-storage] }`"),
        none.error,
      );
    assert.deepEqual(await load(text, { resources: ["acme-storage"] }), {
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
    assert.equal(refused.ok, false);
    if (!refused.ok) {
      assert.ok(
        refused.error.includes("`image.pull` is named by the fleet entry"),
        refused.error,
      );
      assert.ok(
        refused.error.includes("registry: evil.example"),
        refused.error,
      );
    }
    // even with a grant for ghcr.io, the image's own registry decides
    const wrongRegistry = await load(
      memberFile(3000, "web", { image: "evil.example/steal:1" }),
      {
        pullToken: { tokenFrom: "secret:ghcrPullToken", registry: "ghcr.io" },
      },
    );
    assert.equal(wrongRegistry.ok, false);
    if (!wrongRegistry.ok)
      assert.ok(
        wrongRegistry.error.includes(
          "is on `evil.example`, but the fleet entry grants its pull token `secret:ghcrPullToken` only for `ghcr.io`",
        ),
        wrongRegistry.error,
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
    assert.equal(sameName.ok, false);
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
    assert.deepEqual(login(findScript(evil, "pod-selected=")), ["ghcr.io"]);

    const own = await containerFake({ frontDoor: 2201 });
    await provisionPod(
      podInputFor(own, {
        ...podFor(memberFile(3000, "web", { image: "ghcr.io/acme/web:1" }), {}),
      }),
      own.deps,
    );
    assert.deepEqual(login(findScript(own, "pod-selected=")), ["ghcr.io"]);
  });

  it("the grant's token is used for the grant's registry, and the manifest carries it", async () => {
    const f = await containerFake({ frontDoor: 2201 });
    delete f.input.spec.image!.pull;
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
    assert.deepEqual(input.members[0]!.manifest.image.pull, {
      tokenFrom: "secret:ghcrPullToken",
    });
    await provisionPod(input, f.deps);
    assert.deepEqual(login(findScript(f, "pod-selected=")), [
      "registry.example",
    ]);
  });

  it("pullTokenRef: a lone container keeps the operator's own rule; a member's host token is for the engine's registry only", async () => {
    const f = await containerFake();
    const m = f.input.manifest;
    assert.equal(
      pullTokenRef(m, f.input.spec, "evil.example/x:1", { member: false }),
      "secret:ghcrPullToken",
    );
    assert.equal(
      pullTokenRef(m, f.input.spec, "evil.example/x:1", { member: true }),
      undefined,
    );
    assert.equal(
      pullTokenRef(m, f.input.spec, "ghcr.io/acme/x:1", { member: true }),
      "secret:ghcrPullToken",
    );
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
    await assert.rejects(provisionPod(input, f.deps), {
      message: /asks for more than the fleet file grants it[\s\S]*STRIPE_KEY/,
    });
    await assert.rejects(syncPod(input, f.deps), {
      message: /asks for more than the fleet file grants it/,
    });
    // nothing reached the host, and taking a pod down never waits on the grant
    assert.equal(f.sshScripts.length, 0);
    await teardownPod(input, f.deps).catch(() => undefined);
    assert.ok(f.sshScripts.length > 0);
  });

  it("a lone container (no fleet) is its operator's own manifest and is not judged", async () => {
    const f = await containerFake();
    assert.doesNotThrow(() => assertMemberAllowed(f.input.manifest, undefined));
    assert.notEqual(await provision(f.input, f.deps), undefined);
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
    assert.deepEqual(env, {
      PATH: "/usr/bin:/bin",
      LANG: "C.UTF-8",
      SANDBOX_CHANNEL: "production",
      HOME: "/scratch",
    });
    // a grant that names a credential (the schema refuses it; this is the second fence)
    assert.deepEqual(
      computedEnvFor(RUNNER, ["REPLICATOR_STATE_TOKEN", "GITHUB_TOKEN"]),
      { PATH: "/usr/bin:/bin", LANG: "C.UTF-8" },
    );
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
    assert.equal(seen.length, 1);
    assert.deepEqual(Object.keys(seen[0]!).sort(), [
      "HOME",
      "LANG",
      "PATH",
      "SANDBOX_CHANNEL",
    ]);
    assert.ok(!JSON.stringify(seen[0]).includes("LEAK-CANARY"));

    // a lone container's own manifest is its operator's: the runner's environment, as before
    const lone = await containerFake({ env: RUNNER });
    const loneSeen: NodeJS.ProcessEnv[] = [];
    const loneRun = lone.deps.runLocal;
    lone.deps.runLocal = (script, o) => {
      loneSeen.push(o.env);
      return loneRun(script, o);
    };
    await provision(lone.input, lone.deps).catch(() => undefined);
    assert.ok(loneSeen.length > 0);
    assert.equal(loneSeen[0]!.REPLICATOR_STATE_TOKEN, "state-LEAK-CANARY");
  });
});
