/**
 * The seal page: one self-contained file a person opens on a phone from the link `secrets inbox open`
 * prints. They type each secret, it seals in the browser to the inbox's public key, and Send opens GitHub's
 * new-file page for `inbox/<host>/<key id>.sealed` in the HQ, which `secrets inbox accept` reads. Its source is
 * apps/hqrepo/public/seal/index.html (the one page of the landing app, which a copy of this repository
 * carries too; tests/seal-page-site.test.ts pins the source's second site, which a copy does not
 * carry). This pins what makes it safe to type a secret into:
 * the browser port of `seal` opens with the engine's `open`, the page makes no request of its own, its
 * content security policy names exactly the inline script and style it carries, and its words are plain.
 */
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import {
  open,
  sealingKeyFromSeed,
  seedFrom,
} from "../packages/orchestrator/src/mail/crypto";
import { INBOX_BATCH_MARK } from "../packages/orchestrator/src/host/inbox";

const ROOT = path.resolve(__dirname, "..");
const SOURCE = "apps/hqrepo/public/seal/index.html";
const HEADERS = ["apps/hqrepo/public/_headers"];

const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), "utf8");
const page = read(SOURCE);

// The page carries one style, the theme contract's bootstrap (a classic script that only reads the
// theme key) and the module script that seals.
const inline = (tag: "script" | "style" | "bootstrap"): string => {
  const wanted = tag === "bootstrap" ? "script" : tag;
  const found = [
    ...page.matchAll(
      new RegExp(`<${wanted}\\b([^>]*)>([\\s\\S]*?)</${wanted}>`, "g"),
    ),
  ].filter(
    (m) =>
      wanted !== "script" || /type="module"/.test(m[1]!) === (tag === "script"),
  );
  expect(found).toHaveLength(1);
  return found[0]![2]!;
};
const hashOf = (text: string) =>
  `sha256-${crypto.createHash("sha256").update(text).digest("base64")}`;

const HOW =
  `Recompute with sha256 over the exact text between the tags (base64) and put 'sha256-<value>' in the page's ` +
  `<meta http-equiv="Content-Security-Policy"> and in the /seal/* rule of ${HEADERS.join(" and ")}.`;

describe("the seal page", () => {
  it("seals what the engine opens, byte for byte", async () => {
    // The page's script, run as it is. DOM wiring is behind `typeof document`, so Node skips it.
    new Function(inline("script"))();
    const { seal } = (
      globalThis as unknown as {
        __seal: {
          seal: (publicKey: string, plaintext: string) => Promise<string>;
        };
      }
    ).__seal;
    const keys = await sealingKeyFromSeed(
      await seedFrom("a seal page test seed"),
    );
    // A made-up block of key-shaped text, put together here so that no file of the tree holds a whole one
    // (the leak gate and every secret scan refuse a literal PEM block, a fixture included).
    const kind = ["RSA", "PRIVATE", "KEY"].join(" ");
    const pem = `-----BEGIN ${kind}-----\nMIIBOgIBAAJBAKj34GkxFhD90vcNLYLInFEX6Ppy1tPf9Cnzj4p4WGeKLs1Pt8Qu\nKUpRKfFLfRYC9AIKjbJTWit+CqvjWYzvQwECAwEAAQ==\n-----END ${kind}-----\n`;
    for (const value of [
      pem,
      "plain",
      "Zażółć gęślą jaźń ✓ 日本語 🔐",
      "a\r\nb\n\n",
    ]) {
      const sealed = await seal(keys.publicKey, value);
      expect(sealed).toMatch(
        /^v1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/,
      );
      expect(sealed.split(".")).toHaveLength(4);
      expect(await open(keys.privateKey, keys.publicKey, sealed)).toBe(value);
    }
    // A fresh ephemeral key and iv each time: the same input never seals to the same text.
    expect(await seal(keys.publicKey, "x")).not.toBe(
      await seal(keys.publicKey, "x"),
    );
    // Another recipient's key cannot open it.
    const other = await sealingKeyFromSeed(await seedFrom("another seed"));
    await expect(
      open(other.privateKey, other.publicKey, await seal(keys.publicKey, "x")),
    ).rejects.toThrow();
  });

  it("a link asks for each name it carries and seals them as the named batch the engine's accept reads", () => {
    new Function(inline("script"))();
    const { linkNames, batchText } = (
      globalThis as unknown as {
        __seal: {
          linkNames: (n: string) => string[] | null;
          batchText: (values: Record<string, string>) => string;
        };
      }
    ).__seal;
    expect(linkNames("a,b_c, d")).toEqual(["a", "b_c", "d"]);
    expect(linkNames("npmToken")).toEqual(["npmToken"]);
    // None, a repeat, or a name that is not an identifier: no form at all.
    for (const bad of ["", "a,a", "a,b c", "a,1b", "a,<script>"])
      expect({ bad, names: linkNames(bad) }).toEqual({ bad, names: null });
    // A one-line value loses what a paste adds around it; a multi-line one is kept; an empty field is skipped.
    const text = batchText({ a: " tok \n", pem: "l1\nl2\n", skipped: "  " });
    expect(text.startsWith(INBOX_BATCH_MARK)).toBe(true);
    expect(JSON.parse(text.slice(INBOX_BATCH_MARK.length))).toEqual({
      a: "tok",
      pem: "l1\nl2\n",
    });
    expect(batchText({ a: "", b: " " })).toBe("");
  });

  it("a link with a return address gets Send: GitHub's new-file page for the sealed file, and nothing else", () => {
    new Function(inline("script"))();
    const { returnAddress, sendLink } = (
      globalThis as unknown as {
        __seal: {
          returnAddress: (
            r: string | null,
            b: string | null,
            h: string | null,
          ) => { repo: string; branch: string; host: string } | null;
          sendLink: (
            ret: { repo: string; branch: string; host: string },
            publicKey: string,
            sealed: string,
          ) => string;
        };
      }
    ).__seal;
    const ret = returnAddress("acme/hq", "main", "dev-host")!;
    expect(ret).toEqual({ repo: "acme/hq", branch: "main", host: "dev-host" });
    expect(
      returnAddress("acme/hq", "feature/inbox-1", "dev-host"),
    ).not.toBeNull();
    const key = "vrqt_OtTDC_xAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
    const sealed = "v1.AAAA.BBBB.CCCC-_";
    // The address the browser opens: github.com, the repository, the branch, the file for this key, the text.
    expect(sendLink(ret, key, sealed)).toBe(
      "https://github.com/acme/hq/new/main?filename=.hq/inbox/dev-host/vrqt_OtTDC_x.sealed&value=v1.AAAA.BBBB.CCCC-_",
    );
    // Too long for a link: no button, the text is still there to copy or share.
    expect(sendLink(ret, key, "v1." + "A".repeat(7000))).toBe("");
    // Anything that is not a plain name is no address at all (another site, a path, a query, a traversal).
    for (const [r, b, h] of [
      ["evil.example/x", "main", "dev-host"],
      ["acme/hq/extra", "main", "dev-host"],
      ["acme/..", "main", "dev-host"],
      ["acme/hq?x=1", "main", "dev-host"],
      ["//evil.example/hq", "main", "dev-host"],
      ["acme/hq", "main?x=1", "dev-host"],
      ["acme/hq", "a/../b", "dev-host"],
      ["acme/hq", "a//b", "dev-host"],
      ["acme/hq", "main#x", "dev-host"],
      ["acme/hq", "", "dev-host"],
      ["acme/hq", "main", "../x"],
      ["acme/hq", "main", "Dev-Host"],
      ["acme/hq", "main", "dev/host"],
      [null, null, null],
    ] as const)
      expect({ r, b, h, got: returnAddress(r, b, h) }).toEqual({
        r,
        b,
        h,
        got: null,
      });
  });

  it("names no other host and keeps nothing", () => {
    const script = inline("script");
    expect(script).not.toMatch(
      /\bfetch\s*\(|XMLHttpRequest|WebSocket|EventSource|sendBeacon|localStorage|sessionStorage|indexedDB|document\.cookie|pushState|replaceState|import\s*\(|importScripts|\bWorker\b/,
    );
    expect(page).not.toMatch(
      /(?:src|href|action|srcset|poster|data)\s*=\s*["']?\s*(?:https?:)?\/\//i,
    );
    expect(inline("style")).not.toMatch(/url\s*\(|@import/i);
    // The theme contract's bootstrap reads the one theme key and writes nothing.
    expect(inline("bootstrap")).toMatch(
      /localStorage\.getItem\("clanker-theme"\)/,
    );
    expect(inline("bootstrap")).not.toMatch(
      /setItem|removeItem|sessionStorage|indexedDB|document\.cookie|fetch\s*\(/,
    );
    // The one URL-shaped text is the start of GitHub's new-file page, which the Send button opens when a
    // person taps it, and it sits in the script, never in an attribute (no request is made by the page).
    expect(page.match(/https?:\/\/[^\s"'<>)]+/gi) ?? []).toEqual([
      "https://github.com/",
    ]);
    expect(inline("script")).toContain('"https://github.com/"');
    expect(page).not.toMatch(
      /<(?:link|iframe|img|object|embed|audio|video|source|base)\b/i,
    );
    // Every field (made by the script, one per name) switches off the keyboard's helpers.
    for (const helper of [
      "autocomplete",
      "autocapitalize",
      "autocorrect",
      "spellcheck",
    ])
      expect(inline("script")).toContain(`"${helper}"`);
    expect(page).not.toMatch(/<(?:input|textarea)\b/);
    expect(inline("style")).not.toMatch(
      /font-size:\s*(?:[0-9]|1[0-5])(?:\.\d+)?px/,
    );
  });

  it("holds a content security policy that names exactly its inline script and style", () => {
    const want = `default-src 'none'; script-src '${hashOf(inline("bootstrap"))}' '${hashOf(inline("script"))}'; style-src '${hashOf(inline("style"))}'; connect-src 'none'; img-src 'none'; form-action 'none'; base-uri 'none'`;
    const meta = page.match(
      /<meta http-equiv="Content-Security-Policy" content="([^"]*)">/,
    )?.[1];
    expect({ where: "the page's meta tag", policy: meta, how: HOW }).toEqual({
      where: "the page's meta tag",
      policy: want,
      how: HOW,
    });
    for (const file of HEADERS) {
      const rule = read(file).split(/^\/seal\/\*\s*$/m)[1];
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
      "secrets-inbox-open",
      "secrets-inbox-accept",
      "Send to your HQ",
      "never leave this browser",
      "no network request",
      "works once",
    ]) {
      expect(page).toContain(needed);
    }
  });
});
