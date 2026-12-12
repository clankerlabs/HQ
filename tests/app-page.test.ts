/**
 * The GitHub App setup page: one self-contained file a person opens on a phone from the link
 * `setup app link` prints. It shows what the App will be allowed, posts the manifest to GitHub's new-App
 * form, and when GitHub returns with a one-time code it seals the code to the inbox key carried in
 * `state`. Its source is apps/hqrepo/public/app/index.html (tests/app-page-site.test.ts pins the
 * source's second site, which a copy of this repository does not carry). This pins what makes it safe: the code is sealed with the same function as the
 * seal page and opens with the engine's `open`, the page reaches nothing but GitHub's form, a form
 * target that is not GitHub's is refused, its content security policy names exactly the inline script
 * and style it carries, and its words are plain.
 */
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import * as yaml from "yaml";
import {
  buildPurposeManifest,
  buildSetupLink,
} from "../packages/orchestrator/src/host/github-app-setup";
import {
  open,
  sealingKeyFromSeed,
  seedFrom,
} from "../packages/orchestrator/src/mail/crypto";
import { buildManifest } from "../packages/orchestrator/src/setup/github-app";
import { HostSpecSchema } from "../packages/orchestrator/src/schema/host";

const ROOT = path.resolve(__dirname, "..");
const SOURCE = "apps/hqrepo/public/app/index.html";
const SEAL_SOURCE = "apps/hqrepo/public/seal/index.html";
const HEADERS = ["apps/hqrepo/public/_headers"];
// The page takes its own address as an argument: any https address will do.
const PAGE_URL = "https://pages.example.com/app/";

const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), "utf8");
const page = read(SOURCE);

// The page carries one style, the theme contract's bootstrap (a classic script that only reads the
// theme key) and the module script that seals.
const inlineOf = (
  html: string,
  tag: "script" | "style" | "bootstrap",
): string => {
  const wanted = tag === "bootstrap" ? "script" : tag;
  const found = [
    ...html.matchAll(
      new RegExp(`<${wanted}\\b([^>]*)>([\\s\\S]*?)</${wanted}>`, "g"),
    ),
  ].filter(
    (m) =>
      wanted !== "script" || /type="module"/.test(m[1]!) === (tag === "script"),
  );
  expect(found).toHaveLength(1);
  return found[0]![2]!;
};
const inline = (tag: "script" | "style" | "bootstrap") => inlineOf(page, tag);
const hashOf = (text: string) =>
  `sha256-${crypto.createHash("sha256").update(text).digest("base64")}`;

const HOW =
  `Recompute with sha256 over the exact text between the tags (base64) and put 'sha256-<value>' in the page's ` +
  `<meta http-equiv="Content-Security-Policy"> and in the /app/* rule of ${HEADERS.join(" and ")}.`;

interface Checked {
  name?: string;
  repository?: string;
  site?: string;
  permission?: string;
  manifest?: string;
  error?: string;
}
interface Page {
  seal: (publicKey: string, plaintext: string) => Promise<string>;
  checkAction: (text: string) => { href: string; state: string } | null;
  checkManifest: (text: string, self: string) => Checked;
}
const loaded = (): Page => {
  // The page's script, run as it is. DOM wiring is behind `typeof document`, so Node skips it.
  new Function(inline("script"))();
  return (globalThis as unknown as { __app: Page }).__app;
};

const KEY = "A".repeat(43);

describe("the GitHub App setup page", () => {
  it("seals the code with the seal page's function, and the engine opens it", async () => {
    const { seal } = loaded();
    const keys = await sealingKeyFromSeed(
      await seedFrom("an app page test seed"),
    );
    for (const code of ["0123456789abcdef0123", "a1b2c3d4e5f6a7b8c9d0"]) {
      const sealed = await seal(keys.publicKey, code);
      expect(sealed).toMatch(
        /^v1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/,
      );
      expect(await open(keys.privateKey, keys.publicKey, sealed)).toBe(code);
    }
    expect(await seal(keys.publicKey, "x")).not.toBe(
      await seal(keys.publicKey, "x"),
    );
    const other = await sealingKeyFromSeed(await seedFrom("another seed"));
    await expect(
      open(
        other.privateKey,
        other.publicKey,
        await seal(keys.publicKey, "0123456789abcdef0123"),
      ),
    ).rejects.toThrow();

    // The sealing code is the seal page's text, not a rewrite of it.
    const sealScript = inlineOf(read(SEAL_SOURCE), "script");
    const block = (script: string) =>
      script.slice(
        script.indexOf("function b64url"),
        script.indexOf("async function supported") +
          script
            .slice(script.indexOf("async function supported"))
            .indexOf("\n}\n") +
          3,
      );
    expect(block(inline("script")).length).toBeGreaterThan(500);
    expect(block(inline("script"))).toBe(block(sealScript));
    for (const line of [
      'const SEAL_INFO = "orchestrator-mail-seal-v1";',
      "const utf8 = (s) => new TextEncoder().encode(s);",
    ]) {
      expect(inline("script")).toContain(line);
      expect(sealScript).toContain(line);
    }
  });

  it("describes the App the engine's link carries, and posts only to GitHub", () => {
    const { checkAction, checkManifest } = loaded();
    const manifest = buildPurposeManifest({
      purpose: "replicator",
      repository: "acme/widgets",
      redirectUrl: PAGE_URL,
    });
    const link = buildSetupLink({ manifest, page: PAGE_URL, state: KEY });
    const params = new URLSearchParams(link.slice(link.indexOf("#") + 1));
    const target = checkAction(params.get("action")!);
    expect(target).toEqual({
      href: `https://github.com/settings/apps/new?state=${KEY}`,
      state: KEY,
    });
    const info = checkManifest(params.get("manifest")!, PAGE_URL);
    expect(info.error).toBeUndefined();
    expect(info.repository).toBe("acme/widgets");
    // The replicator App's four permissions, each with its access.
    expect(info.permission).toBe(
      "Contents, read and write; Metadata, read only; Workflows, read and write; Actions, read and write",
    );
    expect(JSON.parse(info.manifest!)).toEqual(manifest);
    // The same page address without its trailing slash is the same page.
    expect(
      checkManifest(params.get("manifest")!, PAGE_URL.replace(/\/$/, "")).error,
    ).toBeUndefined();

    // An organization's settings URL is accepted.
    const org = buildSetupLink({
      manifest,
      page: PAGE_URL,
      state: KEY,
      org: "acme-inc",
    });
    const orgAction = new URLSearchParams(org.slice(org.indexOf("#") + 1)).get(
      "action",
    )!;
    expect(checkAction(orgAction)?.href).toBe(
      `https://github.com/organizations/acme-inc/settings/apps/new?state=${KEY}`,
    );
  });

  it("describes a host's sign-in App from the engine's link, and refuses one that sends sign-ins anywhere else", () => {
    const { checkManifest } = loaded();
    // A fixture host read here, not this repository's own host file and not the engine's test helper:
    // the public copy ships this test with neither.
    const spec = HostSpecSchema.parse({
      ...yaml.parse(
        fs.readFileSync(
          path.join(
            ROOT,
            "packages/orchestrator/test/fixtures/manifests/hosts/acme-hel1.yml",
          ),
          "utf8",
        ),
      ),
      gateway: { host: "gw.acme.example", imageTag: "0.3.0" },
    });
    const manifest = buildManifest(spec, { redirectUrl: PAGE_URL });
    const link = buildSetupLink({ manifest, page: PAGE_URL, state: KEY });
    const text = new URLSearchParams(link.slice(link.indexOf("#") + 1)).get(
      "manifest",
    )!;
    const info = checkManifest(text, PAGE_URL);
    expect(info.error).toBeUndefined();
    expect(info.repository).toBe("");
    // The site is the app's own origin, and the one sign-in return address is under it.
    expect(info.site).toBe(manifest.url);
    expect(manifest.callback_urls).toEqual([
      `${manifest.url}/auth/callback/github`,
    ]);
    expect(info.permission).toContain("Contents, read and write");
    const change = (o: Record<string, unknown>) =>
      JSON.stringify({ ...manifest, ...o });
    for (const bad of [
      change({ callback_urls: ["https://evil.example/auth/callback/github"] }),
      change({
        callback_urls: [...manifest.callback_urls, "https://evil.example/x"],
      }),
      change({ callback_urls: [] }),
      change({ callback_urls: undefined }),
      change({ url: `${manifest.url}/path` }),
      change({ url: manifest.url.replace("https:", "http:") }),
      // A repository App never names a sign-in return address.
      change({ url: "https://github.com/acme/widgets" }),
    ])
      expect({ bad, error: typeof checkManifest(bad, PAGE_URL).error }).toEqual(
        { bad, error: "string" },
      );
  });

  it("refuses a form target that is not GitHub's new-App form", () => {
    const { checkAction } = loaded();
    const s = `state=${KEY}`;
    for (const bad of [
      "",
      "not a url",
      `http://github.com/settings/apps/new?${s}`,
      `https://github.com.evil.example/settings/apps/new?${s}`,
      `https://evil.example/settings/apps/new?${s}`,
      `https://evil.example/https://github.com/settings/apps/new?${s}`,
      `https://github.com@evil.example/settings/apps/new?${s}`,
      `https://evil.example@github.com/settings/apps/new?${s}`,
      `https://github.com:8443/settings/apps/new?${s}`,
      `https://api.github.com/settings/apps/new?${s}`,
      `https://gist.github.com/settings/apps/new?${s}`,
      `https://github.com/login?${s}`,
      `https://github.com/settings/apps/new/extra?${s}`,
      `https://github.com/settings/apps/new?${s}#x`,
      `https://github.com/organizations//settings/apps/new?${s}`,
      `https://github.com/organizations/a/b/settings/apps/new?${s}`,
      `javascript:alert(1)`,
      `data:text/html,<p>x</p>`,
      `//github.com/settings/apps/new?${s}`,
      "https://github.com/settings/apps/new",
      "https://github.com/settings/apps/new?state=short",
      `https://github.com/settings/apps/new?${s}&other=1`,
      `https://github.com/settings/apps/new?${s}&state=${KEY}`,
      `https://github.com/settings/apps/new?other=${KEY}`,
    ]) {
      expect({ target: bad, accepted: checkAction(bad) }).toEqual({
        target: bad,
        accepted: null,
      });
    }
  });

  it("refuses an App description the page does not describe", () => {
    const { checkManifest } = loaded();
    const good = buildPurposeManifest({
      purpose: "replicator",
      repository: "acme/widgets",
      redirectUrl: PAGE_URL,
    });
    const text = (o: Record<string, unknown>) =>
      JSON.stringify({ ...good, ...o });
    for (const bad of [
      "",
      "[]",
      "null",
      text({ redirect_url: "https://evil.example/app/" }),
      text({ redirect_url: "https://pages.example.com/other/" }),
      text({ url: "https://evil.example/acme/widgets" }),
      text({ url: "https://github.com/acme" }),
      text({ url: "https://github.com/acme/widgets/issues" }),
      text({ default_permissions: {} }),
      text({ default_permissions: { contents: "admin" } }),
      text({ default_permissions: { contents: "none" } }),
      text({ default_permissions: { Contents: "write" } }),
      // more permissions than any purpose holds
      text({
        default_permissions: Object.fromEntries(
          Array.from({ length: 9 }, (_, i) => [`permission_${i}`, "read"]),
        ),
      }),
      text({ default_events: ["push"] }),
      text({ hook_attributes: { url: "https://evil.example/hook" } }),
      text({ public: true }),
      text({ request_oauth_on_install: true }),
      text({ name: "" }),
    ]) {
      expect({
        manifest: bad,
        error: typeof checkManifest(bad, PAGE_URL).error,
      }).toEqual({
        manifest: bad,
        error: "string",
      });
    }
  });

  it("names no other host and keeps nothing", () => {
    const script = inline("script");
    expect(script).not.toMatch(
      /\bfetch\s*\(|XMLHttpRequest|WebSocket|EventSource|sendBeacon|localStorage|sessionStorage|indexedDB|document\.cookie|pushState|import\s*\(|importScripts|\bWorker\b|\.submit\s*\(/,
    );
    // The one use of the history API: the code leaves the address bar, nothing else is written.
    expect(script.match(/replaceState/g)).toHaveLength(1);
    expect(script).toContain(
      'history.replaceState(null, "", location.pathname);',
    );
    // The page names no address. The one place a host is named is the check of the form target.
    expect(page).not.toMatch(
      /(?:src|href|action|srcset|poster|data)\s*=\s*["']?\s*(?:https?:)?\/\//i,
    );
    expect(inline("style")).not.toMatch(/url\s*\(|@import/i);
    expect(inline("bootstrap")).toMatch(
      /localStorage\.getItem\("clanker-theme"\)/,
    );
    expect(inline("bootstrap")).not.toMatch(
      /setItem|removeItem|sessionStorage|indexedDB|document\.cookie|fetch\s*\(/,
    );
    const meta = page.match(
      /<meta http-equiv="Content-Security-Policy" content="([^"]*)">/,
    )![1]!;
    const withoutPolicy = page.replace(meta, "");
    expect(withoutPolicy.match(/https?:\/\/[^\s"'<>)]+/gi) ?? []).toEqual([]);
    expect(script.match(/github\.com/g)).toHaveLength(2);
    expect(script).toContain(
      'u.protocol !== "https:" || u.hostname !== "github.com"',
    );
    expect(page).not.toMatch(
      /<(?:link|iframe|img|object|embed|audio|video|source|base)\b/i,
    );
    // The only form posts, and its target is set by the script after the check; the markup names none.
    expect(page.match(/<form\b[^>]*>/g)).toEqual([
      '<form id="go" method="post" autocomplete="off">',
    ]);
    expect(script.match(/\.action\s*=/g)).toHaveLength(1);
    expect(script).toContain('$("go").action = target.href;');
    for (const tag of page.match(/<(?:input|textarea)\b[^>]*>/g) ?? []) {
      expect(tag).toMatch(/autocomplete="off"/);
      expect(tag).toMatch(/autocapitalize="off"/);
      expect(tag).toMatch(/spellcheck="false"/);
    }
    expect(inline("style")).not.toMatch(
      /font-size:\s*(?:[0-9]|1[0-5])(?:\.\d+)?px/,
    );
  });

  it("holds a content security policy that names exactly its inline script and style and posts only to GitHub", () => {
    const want = `default-src 'none'; script-src '${hashOf(inline("bootstrap"))}' '${hashOf(inline("script"))}'; style-src '${hashOf(inline("style"))}'; connect-src 'none'; img-src 'none'; form-action https://github.com; base-uri 'none'`;
    const meta = page.match(
      /<meta http-equiv="Content-Security-Policy" content="([^"]*)">/,
    )?.[1];
    expect({ where: "the page's meta tag", policy: meta, how: HOW }).toEqual({
      where: "the page's meta tag",
      policy: want,
      how: HOW,
    });
    for (const file of HEADERS) {
      // The rule ends at the next blank line.
      const rule = read(file)
        .split(/^\/app\/\*\s*$/m)[1]
        ?.split(/\n\s*\n/)[0];
      expect(rule).toBeDefined();
      const headers = Object.fromEntries(
        [...rule!.matchAll(/^ {2}([A-Za-z-]+): (.*)$/gm)].map((m) => [
          m[1],
          m[2],
        ]),
      );
      expect({
        where: file,
        policy: headers["Content-Security-Policy"],
        how: HOW,
      }).toEqual({
        where: file,
        policy: `${want}; frame-ancestors 'none'`,
        how: HOW,
      });
      expect(headers["Referrer-Policy"]).toBe("no-referrer");
      expect(headers["X-Content-Type-Options"]).toBe("nosniff");
      expect(headers["Cache-Control"]).toBe("no-store");
      // Pages appends matching rules, so the broader rule's values are detached for this path.
      expect(rule).toMatch(/^ {2}! Cache-Control$/m);
      expect(rule).toMatch(/^ {2}! Referrer-Policy$/m);
    }
    // GitHub is the only host a form may post to, redirects included.
    expect(want.match(/form-action ([^;]*)/)![1]).toBe("https://github.com");
  });

  it("says its words plainly, in no first person plural", () => {
    const visible = page
      .replace(/<script\b[\s\S]*?<\/script>/g, " ")
      .replace(/<style\b[\s\S]*?<\/style>/g, " ")
      .replace(/<[^>]+>/g, " ");
    const meta = [...page.matchAll(/\bcontent="([^"]*)"/g)]
      .map((m) => m[1])
      .join(" ");
    const strings = [...inline("script").matchAll(/"([^"\n]{12,})"/g)]
      .map((m) => m[1])
      .join(" ");
    const words = `${visible} ${meta} ${strings}`;
    expect(words).not.toMatch(/\b(?:we|us|our|ours|we're|we'll)\b/i);
    expect(words).not.toMatch(/[—–]/);
    for (const needed of [
      "setup-github-app",
      "sealed",
      "never leaves this browser",
      "makes no network request",
      "single use",
      "Continue to GitHub",
    ]) {
      expect(page).toContain(needed);
    }
  });
});
