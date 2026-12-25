/**
 * The GitHub App setup page: one self-contained file a person opens on a phone from the link
 * `setup app link` prints. It shows what the App will be allowed, posts the manifest to GitHub's new-App
 * form, and when GitHub returns with a one-time code it seals the code to the inbox key carried in
 * `state`. Its source is apps/hqrepo/public/app/index.html (tests/app-page-site.test.ts pins the
 * source's second site, which a copy of this repository does not carry). This pins what makes it safe: the code is sealed with the same function as the
 * seal page and opens with the engine's `open`, the page reaches nothing but GitHub's form, a form
 * target that is not GitHub's is refused, the manifest it posts is built from an allow-list of fields and
 * of permission sets (the engine's own), the owning account is shown, the code is sealed only after the
 * person ticks that the key's fingerprint matches the one their run printed, its content security policy
 * names exactly the inline script and style it carries, and its words are plain.
 */
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import * as yaml from "yaml";
import {
  buildPurposeManifest,
  buildSetupLink,
} from "../packages/orchestrator/src/host/github-app-setup";
import { GITHUB_APP_PURPOSES } from "../packages/orchestrator/src/host/github-app-purposes";
import { inboxKeyFingerprint } from "../packages/orchestrator/src/host/inbox";
import {
  open,
  sealingKeyFromSeed,
  seedFrom,
} from "../packages/orchestrator/src/mail/crypto";
import {
  buildManifest,
  signInPermissions,
} from "../packages/orchestrator/src/setup/github-app";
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
  fingerprint: (publicKey: string) => Promise<string>;
  checkAction: (
    text: string,
  ) => { href: string; state: string; org: string } | null;
  checkManifest: (text: string, self: string) => Checked;
  REPOSITORY_SETS: Record<string, string>[];
  SITE_SETS: Record<string, string>[];
}
const loaded = (): Page => {
  // The page's script, run as it is. DOM wiring is behind `typeof document`, so Node skips it.
  new Function(inline("script"))();
  return (globalThis as unknown as { __app: Page }).__app;
};

const KEY = "A".repeat(43);
/** The key of the raw bytes 0x00..0x1f and its fingerprint: the pair the engine and the seal page are held to. */
const VECTOR_KEY = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8";
const VECTOR_FINGERPRINT = "630d-cd29-66c4-3366-9112";

interface El {
  id: string;
  hidden: boolean;
  disabled: boolean;
  checked: boolean;
  textContent: string;
  value: string;
  action: string;
  className: string;
  listeners: Record<string, ((event: unknown) => unknown)[]>;
  addEventListener(type: string, fn: (event: unknown) => unknown): void;
  focus(): void;
  select(): void;
  setSelectionRange(): void;
}

/** Just enough of a document for the page's wiring to run in Node: elements by id; nothing renders. */
function fakeDom(ids: string[]) {
  const make = (id: string): El => ({
    id,
    hidden: false,
    disabled: false,
    checked: false,
    textContent: "",
    value: "",
    action: "",
    className: "",
    listeners: {},
    addEventListener(type, fn) {
      (this.listeners[type] ??= []).push(fn);
    },
    focus() {},
    select() {},
    setSelectionRange() {},
  });
  const els = new Map<string, El>(ids.map((id) => [id, make(id)]));
  return {
    el: (id: string) => els.get(id)!,
    document: {
      getElementById: (id: string) => els.get(id) ?? null,
      execCommand: () => false,
    },
    fire: async (id: string, type: string, event: unknown = {}) => {
      for (const fn of els.get(id)!.listeners[type] ?? []) await fn(event);
    },
  };
}

const PAGE_IDS = [
  "err",
  "nosupport",
  "idle",
  "start",
  "go",
  "manifest",
  "appname",
  "owner",
  "scope",
  "repo",
  "only",
  "perm",
  "startfp",
  "install",
  "continue",
  "verify",
  "fp",
  "match",
  "sealit",
  "result",
  "sealed",
  "copy",
  "copied",
];

/** Wait for what the page does on other threads (its key work), which a busy machine is slow at. One that never happens is left to the test's own checks. */
async function settle(done: () => boolean = () => true): Promise<void> {
  const until = Date.now() + 4000;
  do await new Promise((r) => setTimeout(r, 30));
  while (!done() && Date.now() < until);
}

/** Run the page's script with a document and a location, as a browser would, then `then`; the globals are put back. */
async function runWired(
  dom: ReturnType<typeof fakeDom>,
  where: { hash?: string; search?: string },
  then: (replaced: string[]) => Promise<void> | void,
  loaded?: () => boolean,
): Promise<void> {
  const g = globalThis as unknown as Record<string, unknown>;
  const saved = ["document", "location", "history"].map(
    (k) => [k, g[k], k in g] as const,
  );
  const replaced: string[] = [];
  g.document = dom.document;
  g.location = {
    hash: where.hash ?? "",
    search: where.search ?? "",
    pathname: "/app/",
    origin: "https://pages.example.com",
  };
  g.history = {
    replaceState: (_s: unknown, _t: string, url: string) => replaced.push(url),
  };
  try {
    new Function(inline("script"))();
    await settle(loaded);
    await then(replaced);
  } finally {
    for (const [k, v, had] of saved) {
      if (had) g[k] = v;
      else delete g[k];
    }
  }
}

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
      // No organisation in the address: the App would belong to the signed-in person's own account.
      org: "",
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
    // The owning account is read out of the address, for the page to show.
    expect(checkAction(orgAction)?.org).toBe("acme-inc");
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

  it("posts a manifest built from an allow-list: a field the page does not describe, or a value outside it, is refused", () => {
    const { checkManifest } = loaded();
    const good = buildPurposeManifest({
      purpose: "release",
      repository: "acme/widgets",
      redirectUrl: PAGE_URL,
    });
    const text = (o: Record<string, unknown>) =>
      JSON.stringify({ ...good, ...o });
    // Each of these passed the page before it posted the whole object it was given.
    for (const probe of [
      { setup_url: "https://evil.example/setup" },
      { setup_url: "" },
      { public: 1 },
      { public: "true" },
      { request_oauth_on_install: 1 },
      { hook_attributes: {} },
      { webhook_secret: "x" },
      { default_events: ["workflow_run"] },
      {
        default_permissions: {
          ...good.default_permissions,
          administration: "write",
        },
      },
      {
        default_permissions: { ...good.default_permissions, secrets: "write" },
      },
      { default_permissions: { ...good.default_permissions, issues: "write" } },
      { default_permissions: { contents: "write" } },
      { default_permissions: { contents: "write", metadata: "write" } },
      { callback_urls: ["https://evil.example/cb"] },
      { name: "<b>x</b>" },
      { description: "x".repeat(401) },
      { description: 7 },
    ]) {
      const got = checkManifest(text(probe), PAGE_URL);
      expect({ probe, error: typeof got.error }).toEqual({
        probe,
        error: "string",
      });
    }
    // A field of the prototype's name is a field like any other.
    expect(
      checkManifest(`{"__proto__":{"x":1},"name":"a"}`, PAGE_URL).error,
    ).toMatch(/field this page does not describe/);
    // What is posted is rebuilt from the checked fields, so what it was given beyond them cannot ride along.
    const ok = checkManifest(text({ public: false }), PAGE_URL);
    expect(ok.error).toBeUndefined();
    expect(JSON.parse(ok.manifest!)).toEqual({
      name: good.name,
      url: good.url,
      redirect_url: good.redirect_url,
      description: good.description,
      public: false,
      default_permissions: good.default_permissions,
      default_events: [],
      request_oauth_on_install: false,
    });
    expect(Object.keys(JSON.parse(ok.manifest!))).toEqual([
      "name",
      "url",
      "redirect_url",
      "description",
      "public",
      "default_permissions",
      "default_events",
      "request_oauth_on_install",
    ]);
  });

  it("holds the same permission sets as the engine's manifests, and nothing wider", () => {
    const { REPOSITORY_SETS, SITE_SETS, checkManifest } = loaded();
    const sort = (sets: Record<string, string>[]) =>
      sets.map((x) => JSON.stringify(Object.entries(x).sort())).sort();
    // The sets a release App of each purpose holds, and the sign-in App's with and without the members.
    expect(sort(REPOSITORY_SETS)).toEqual(
      sort(
        Object.values(GITHUB_APP_PURPOSES).map(
          (p) => p.permissions as Record<string, string>,
        ),
      ),
    );
    const gateway = (extra: Record<string, unknown>) =>
      HostSpecSchema.parse({
        ...yaml.parse(
          fs.readFileSync(
            path.join(
              ROOT,
              "packages/orchestrator/test/fixtures/manifests/hosts/acme-hel1.yml",
            ),
            "utf8",
          ),
        ),
        gateway: { host: "gw.acme.example", imageTag: "0.3.0", ...extra },
      });
    expect(sort(SITE_SETS)).toEqual(
      sort([
        signInPermissions(gateway({})),
        signInPermissions(gateway({ githubOrg: "acme" })),
      ]),
    );
    expect(SITE_SETS).toHaveLength(2);
    // The sign-in App is never given Workflows (a pod's code would run with the repository's deploy secrets).
    const spec = gateway({});
    const signIn = buildManifest(spec, { redirectUrl: PAGE_URL });
    expect(
      checkManifest(
        JSON.stringify({
          ...signIn,
          default_permissions: {
            ...signIn.default_permissions,
            workflows: "write",
          },
        }),
        PAGE_URL,
      ).error,
    ).toMatch(/set of permissions/);
    // Every set the engine builds passes.
    expect(
      checkManifest(JSON.stringify(signIn), PAGE_URL).error,
    ).toBeUndefined();
    expect(
      checkManifest(
        JSON.stringify(
          buildManifest(gateway({ githubOrg: "acme" }), {
            redirectUrl: PAGE_URL,
          }),
        ),
        PAGE_URL,
      ).error,
    ).toBeUndefined();
  });

  it("fingerprints a key as the engine does", async () => {
    const { fingerprint } = loaded();
    expect(await fingerprint(VECTOR_KEY)).toBe(VECTOR_FINGERPRINT);
    expect(inboxKeyFingerprint(VECTOR_KEY)).toBe(VECTOR_FINGERPRINT);
    const made = await sealingKeyFromSeed(await seedFrom("an app fingerprint"));
    for (const key of [
      made.publicKey,
      "A".repeat(43),
      ...Array.from({ length: 25 }, () =>
        crypto.randomBytes(32).toString("base64url"),
      ),
    ])
      expect({ key, fp: await fingerprint(key) }).toEqual({
        key,
        fp: inboxKeyFingerprint(key),
      });
  });

  it("shows who would own the App, and the key's fingerprint, before it posts anything", async () => {
    const manifest = buildPurposeManifest({
      purpose: "replicator",
      repository: "acme/widgets",
      redirectUrl: "https://pages.example.com/app/",
    });
    for (const [org, shown] of [
      [undefined, /your personal account/],
      ["acme-inc", /the organisation acme-inc/],
    ] as const) {
      const link = buildSetupLink({
        manifest,
        page: "https://pages.example.com/app/",
        state: VECTOR_KEY,
        org,
      });
      const dom = fakeDom(PAGE_IDS);
      dom.el("start").hidden = true;
      await runWired(
        dom,
        { hash: link.slice(link.indexOf("#")) },
        () => {
          expect(dom.el("start").hidden).toBe(false);
          expect(dom.el("owner").textContent).toMatch(shown);
          expect(dom.el("startfp").textContent).toBe(VECTOR_FINGERPRINT);
          expect(dom.el("err").textContent).toBe("");
          expect(JSON.parse(dom.el("manifest").value)).toEqual(manifest);
          expect(dom.el("go").action).toContain(VECTOR_KEY);
        },
        () => !dom.el("start").hidden && dom.el("startfp").textContent !== "",
      );
    }
    // A description that carries a field the page does not describe shows nothing to post.
    const link = buildSetupLink({
      manifest: { ...manifest, setup_url: "https://evil.example/" } as never,
      page: "https://pages.example.com/app/",
      state: VECTOR_KEY,
    });
    const dom = fakeDom(PAGE_IDS);
    dom.el("start").hidden = true;
    await runWired(dom, { hash: link.slice(link.indexOf("#")) }, () => {
      expect(dom.el("start").hidden).toBe(true);
      expect(dom.el("manifest").value).toBe("");
      expect(dom.el("err").textContent).toMatch(
        /field this page does not describe \(setup_url\)/,
      );
    });
  });

  it("on GitHub's return it holds the code unsealed until the key's fingerprint is ticked as matching, then seals it to that key", async () => {
    const keys = await sealingKeyFromSeed(await seedFrom("a return seed"));
    const code = "0123456789abcdef0123";
    const dom = fakeDom(PAGE_IDS);
    dom.el("verify").hidden = true;
    dom.el("result").hidden = true;
    dom.el("match").disabled = true;
    dom.el("sealit").disabled = true;
    await runWired(
      dom,
      { search: `?code=${code}&state=${keys.publicKey}` },
      async (replaced) => {
        // The code is out of the address bar at once.
        expect(replaced).toEqual(["/app/"]);
        // The fingerprint is shown, and nothing is sealed yet: the code waits for the person.
        expect(dom.el("verify").hidden).toBe(false);
        expect(dom.el("fp").textContent).toBe(
          inboxKeyFingerprint(keys.publicKey),
        );
        expect(dom.el("match").disabled).toBe(false);
        expect(dom.el("sealit").disabled).toBe(true);
        await dom.fire("sealit", "click");
        expect(dom.el("sealed").value).toBe("");
        expect(dom.el("result").hidden).toBe(true);
        // The tick enables the button, and the sealed text opens with the key the fingerprint names.
        dom.el("match").checked = true;
        await dom.fire("match", "change");
        expect(dom.el("sealit").disabled).toBe(false);
        await dom.fire("sealit", "click");
        await settle(() => !dom.el("result").hidden);
        expect(dom.el("result").hidden).toBe(false);
        expect(
          await open(keys.privateKey, keys.publicKey, dom.el("sealed").value),
        ).toBe(code);
        expect(dom.el("sealed").value).not.toContain(code);
      },
      () => !dom.el("match").disabled,
    );
    // A return without a key of the right shape, or without a code, offers nothing to seal.
    for (const search of [
      `?code=${code}&state=short`,
      `?code=x&state=${keys.publicKey}`,
      `?code=${code}`,
    ]) {
      const bad = fakeDom(PAGE_IDS);
      bad.el("verify").hidden = true;
      await runWired(bad, { search }, () => {
        expect({ search, verify: bad.el("verify").hidden }).toEqual({
          search,
          verify: true,
        });
        expect(bad.el("err").textContent).toMatch(
          /does not carry a one-time code/,
        );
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
      "passes through GitHub and this site's edge before the page runs",
      "makes no network request",
      "single use",
      "Continue to GitHub",
      "This matches what my agent or the run printed.",
      "Paste it only to your own agent or workflow.",
      "The run log of a public repository is readable by anyone",
    ]) {
      expect(page).toContain(needed);
    }
    // The claims that were not true are gone: the code does pass GitHub and the edge unsealed, and a sealed text
    // opens for whoever holds the key in the link.
    expect(page).not.toMatch(
      /never leaves this browser|safe to paste|is not a secret/i,
    );
  });
});
