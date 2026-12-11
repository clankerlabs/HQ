import {
  EnvValue,
  GitRef,
  GitRemoteUrl,
  HostnameLabel,
  HttpsUrl,
  ImageRef,
  PathRegexp,
  RelativePath,
  UrlPath,
  traefikToken,
} from "../src/schema/safe.js";

/**
 * The `safe` schema module: what text a repository's file may hand to something the
 * engine generates. Each validator: what it takes, and what it refuses by name
 * (the refusal message says which characters are allowed).
 */

const HOSTILE = [
  "x$(touch /tmp/pwn)",
  "x`touch /tmp/pwn`",
  "x';touch /tmp/pwn;'",
  'x"; touch /tmp/pwn; "',
  "x\ntouch /tmp/pwn",
  "x y",
  "x;y",
  "x|y",
  "x$(PWN)",
];

const table = (
  schema: {
    safeParse: (v: unknown) => { success: boolean };
  },
  ok: string[],
  refused: string[],
) => {
  for (const v of ok)
    expect({ v, ok: schema.safeParse(v).success }).toEqual({ v, ok: true });
  for (const v of refused)
    expect({ v, ok: schema.safeParse(v).success }).toEqual({ v, ok: false });
};

describe("schema/safe.ts", () => {
  it("GitRef: a branch or tag name, never an option or shell syntax", () => {
    table(
      GitRef,
      ["main", "develop", "release/1.2", "v1.2.3", "fix+1", "user@feature"],
      [
        "-rf",
        "--upload-pack=x",
        "/abs",
        ".hidden",
        "a..b",
        "a//b",
        "a.lock",
        "a/",
        "a@{1}",
        "",
        ...HOSTILE,
      ],
    );
  });

  it("UrlPath: URL characters only", () => {
    table(
      UrlPath,
      [
        "/",
        "/healthz",
        "/api/health/ready",
        "/a/b?c=d&e=f",
        "/_expo",
        "/x%20y",
      ],
      [
        "healthz",
        "/a b",
        "/a;b",
        "/a'b",
        "/a$b",
        "/a`b",
        "/a(b)",
        "/a\nb",
        ...HOSTILE.map((h) => `/${h}`),
      ],
    );
  });

  it("PathRegexp: any Go regexp except a backtick or a control character", () => {
    table(
      PathRegexp,
      ["\\.(bundle|map)$", "^/api/v[0-9]+/", "[a-z]+", "(?i)/ASSETS"],
      ["", "a`b", "a`) || Host(`b", "a\nb", "a\u0000b"],
    );
    // a refusal says why
    const r = PathRegexp.safeParse("a`b");
    expect(JSON.stringify(r)).toContain("backtick");
  });

  it("the Traefik quoting function refuses what could end the quote", () => {
    expect(traefikToken("/_expo")).toBe("`/_expo`");
    expect(traefikToken("\\.(bundle|map)$")).toBe("`\\.(bundle|map)$`");
    expect(() => traefikToken("a`b")).toThrow(/backtick/);
    expect(() => traefikToken("a\nb")).toThrow(/control/);
  });

  it("HostnameLabel, ImageRef", () => {
    table(
      HostnameLabel,
      ["dev-alice", "a", "a1"],
      ["-a", "a-", "A", "a.b", ...HOSTILE],
    );
    table(
      ImageRef,
      [
        "ghcr.io/clankerlabs/factory-base:1",
        "ghcr.io/acme/web:factory",
        "registry.example:5000/a/b:tag",
        "ubuntu",
        `ghcr.io/a/b@sha256:${"a".repeat(64)}`,
      ],
      ["", "a b", "ghcr.io/a/b:", "ghcr.io/a/b@sha256:xyz", ...HOSTILE],
    );
  });

  it("GitRemoteUrl, HttpsUrl", () => {
    table(
      GitRemoteUrl,
      [
        "https://github.com/acme/web",
        "https://github.com/acme/web.git",
        "ssh://git@host.example:22/acme/web",
        "git@github.com:acme/web.git",
      ],
      [
        "http://x/y",
        "file:///etc",
        "javascript:alert(1)",
        "https://x/y z",
        ...HOSTILE.map((h) => `https://github.com/acme/${h}`),
      ],
    );
    table(
      HttpsUrl,
      ["https://service.example.com/mcp/", "https://x.example/a?b=c&d=e"],
      [
        "http://x",
        "https://x/y z",
        "https://x/$(id)",
        "https://x/`id`",
        "https://x/';id",
        ...HOSTILE.map((h) => `https://x/${h}`),
      ],
    );
  });

  it("EnvValue and RelativePath", () => {
    table(
      EnvValue,
      ["", "a b", "https://x/y?z=1", "it's $HOME"],
      ["a\nb", "a\rb", "a\u0000b"],
    );
    table(
      RelativePath,
      [
        ".env.local",
        "Procfile.dev",
        "scripts/factory/x.sh",
        "src/**",
        "apps/w/.wrangler/tmp/dev-*/index.js.map",
      ],
      [
        "",
        "/etc/passwd",
        "../x",
        "a/../b",
        "a b",
        "a;b",
        "a$b",
        "a`b",
        "a'b",
        "a\nb",
      ],
    );
  });
});
