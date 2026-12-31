import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ingressProvider } from "../src/providers/ingress/index.ts";
import { readHostFiles } from "../src/host/files.ts";
import { freshSpec } from "./helpers/specs.ts";

/**
 * The ingress seam's contract, per provider. The host engine, the program and
 * the converge ask these questions and nothing else
 * (`tests/no-vendor-branches.test.ts` keeps it so).
 */
describe("ingressProvider", () => {
  const tunnel = freshSpec();
  const none = freshSpec({
    machine: { provider: "existing" },
    runtime: "compose",
    transport: {
      provider: "ssh",
      ssh: { address: "198.51.100.7", user: "ubuntu" },
    },
    ingress: { provider: "none" },
  } as never);

  it("selects the provider the spec names", () => {
    assert.equal(ingressProvider(tunnel).id, "cloudflare-tunnel");
    assert.equal(ingressProvider(none).id, "none");
  });

  it("cloudflare-tunnel: its token is the credential, the stack must name the tunnel, the converge needs the delivered token and runs cloudflared with it in a 0600 file", async () => {
    const p = ingressProvider(tunnel);
    assert.equal(p.requiresTunnelId, true);
    assert.equal(p.publishesNames, true);
    const got = p.preflightSecrets(tunnel);
    assert.equal(got.length, 1);
    assert.deepEqual(got[0]!, {
      ref: tunnel.ingress.tokenFrom,
      why: got[0]!.why,
    });
    assert.ok(got[0]!.why.includes("tunnel"), got[0]!.why);
    assert.throws(() => p.checkConverge(tunnel, undefined), {
      message: /ingress is cloudflare-tunnel but no tunnel token was provided/,
    });
    assert.doesNotThrow(() => p.checkConverge(tunnel, "tok"));
    const script = p.convergeScript(tunnel, "tok-VALUE")!;
    assert.ok(script.includes("cloudflared.env"), script);
    assert.ok(script.includes("'tok-VALUE'"), script);
    assert.doesNotMatch(script, /docker run[^\n]*--token/);

    const seen: string[] = [];
    const token = await p.convergeSecret(
      tunnel,
      { tunnelId: "tun-1" },
      () => "api-token",
      async (url, init) => {
        seen.push(`${url} ${init?.headers?.Authorization}`);
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ success: true, result: "jwt" }),
        };
      },
    );
    assert.equal(token, "jwt");
    assert.equal(seen.length, 1);
    assert.match(seen[0]!, /cfd_tunnel\/tun-1\/token Bearer api-token$/);
  });

  it("cloudflare-tunnel publishes Traefik's port on the loopback only; none keeps the file's own line", () => {
    const files = readHostFiles();
    const published = (spec: typeof tunnel) =>
      ingressProvider(spec).traefik(spec, files).compose;
    assert.ok(published(tunnel).includes('- "127.0.0.1:80:80"'));
    assert.doesNotMatch(published(tunnel), /- "80:80"/);
    assert.ok(published(none).includes('- "80:80"'));
    assert.ok(!published(none).includes("127.0.0.1"));
    // A compose file without the line is an error, never a silent open port.
    assert.throws(
      () =>
        ingressProvider(tunnel).traefik(tunnel, {
          ...files,
          traefikCompose: "services: {}\n",
        }),
      { message: /no `- "80:80"` line/ },
    );
  });

  it("none: nothing is declared, no credential, no tunnel, no script, and a delivered token is refused", async () => {
    const p = ingressProvider(none);
    assert.equal(p.requiresTunnelId, false);
    assert.equal(p.publishesNames, false);
    assert.deepEqual(p.preflightSecrets(none), []);
    assert.equal(p.convergeScript(none, undefined), undefined);
    assert.doesNotThrow(() => p.checkConverge(none, undefined));
    assert.throws(() => p.checkConverge(none, "tok"), {
      message: /ingress is none but a tunnel token was provided/,
    });
    assert.equal(
      await p.convergeSecret(
        none,
        {},
        () => undefined,
        async () => {
          throw new Error("no request is made");
        },
      ),
      undefined,
    );
  });
});
