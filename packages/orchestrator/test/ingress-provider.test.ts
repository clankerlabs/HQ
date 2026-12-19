import { ingressProvider } from "../src/providers/ingress/index.js";
import { readHostFiles } from "../src/host/files.js";
import { freshSpec } from "./helpers/specs.js";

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
    expect(ingressProvider(tunnel).id).toBe("cloudflare-tunnel");
    expect(ingressProvider(none).id).toBe("none");
  });

  it("cloudflare-tunnel: its token is the credential, the stack must name the tunnel, the converge needs the delivered token and runs cloudflared with it in a 0600 file", async () => {
    const p = ingressProvider(tunnel);
    expect(p.requiresTunnelId).toBe(true);
    expect(p.publishesNames).toBe(true);
    expect(p.preflightSecrets(tunnel)).toEqual([
      { ref: tunnel.ingress.tokenFrom, why: expect.stringContaining("tunnel") },
    ]);
    expect(() => p.checkConverge(tunnel, undefined)).toThrow(
      "ingress is cloudflare-tunnel but no tunnel token was provided",
    );
    expect(() => p.checkConverge(tunnel, "tok")).not.toThrow();
    const script = p.convergeScript(tunnel, "tok-VALUE")!;
    expect(script).toContain("cloudflared.env");
    expect(script).toContain("'tok-VALUE'");
    expect(script).not.toMatch(/docker run[^\n]*--token/);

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
    expect(token).toBe("jwt");
    expect(seen).toEqual([
      expect.stringMatching(/cfd_tunnel\/tun-1\/token Bearer api-token$/),
    ]);
  });

  it("cloudflare-tunnel publishes Traefik's port on the loopback only; none keeps the file's own line", () => {
    const files = readHostFiles();
    const published = (spec: typeof tunnel) =>
      ingressProvider(spec).traefik(spec, files).compose;
    expect(published(tunnel)).toContain('- "127.0.0.1:80:80"');
    expect(published(tunnel)).not.toMatch(/- "80:80"/);
    expect(published(none)).toContain('- "80:80"');
    expect(published(none)).not.toContain("127.0.0.1");
    // A compose file without the line is an error, never a silent open port.
    expect(() =>
      ingressProvider(tunnel).traefik(tunnel, {
        ...files,
        traefikCompose: "services: {}\n",
      }),
    ).toThrow(/no `- "80:80"` line/);
  });

  it("none: nothing is declared, no credential, no tunnel, no script, and a delivered token is refused", async () => {
    const p = ingressProvider(none);
    expect(p.requiresTunnelId).toBe(false);
    expect(p.publishesNames).toBe(false);
    expect(p.preflightSecrets(none)).toEqual([]);
    expect(p.convergeScript(none, undefined)).toBeUndefined();
    expect(() => p.checkConverge(none, undefined)).not.toThrow();
    expect(() => p.checkConverge(none, "tok")).toThrow(
      "ingress is none but a tunnel token was provided",
    );
    await expect(
      p.convergeSecret(
        none,
        {},
        () => undefined,
        async () => {
          throw new Error("no request is made");
        },
      ),
    ).resolves.toBeUndefined();
  });
});
