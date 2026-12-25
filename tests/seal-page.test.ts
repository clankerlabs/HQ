/**
 * The seal page: one self-contained file a person opens on a phone from the link `secrets inbox open`
 * prints. They type each secret, it seals in the browser to the inbox's public key and shows the sealed text,
 * which they copy and paste to their agent; `secrets inbox accept` reads that text. Its source is
 * apps/hqrepo/public/seal/index.html (the one page of the landing app, which a copy of this repository
 * carries too; tests/seal-page-site.test.ts pins the source's second site, which a copy does not
 * carry). This pins what makes it safe to type a secret into:
 * the browser port of `seal` opens with the engine's `open`, the page makes no request of its own, its
 * content security policy names exactly the inline script and style it carries, its words are plain, and
 * it shows the key's fingerprint (the same one the engine prints) and seals nothing until the person has
 * ticked that the two match: the link carries the key, so a link from anyone else is a key they hold.
 */
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import {
  open,
  sealingKeyFromSeed,
  seedFrom,
} from "../packages/orchestrator/src/mail/crypto";
import {
  INBOX_BATCH_MARK,
  inboxKeyFingerprint,
} from "../packages/orchestrator/src/host/inbox";

const ROOT = path.resolve(__dirname, "..");
const SOURCE = "apps/hqrepo/public/seal/index.html";
const HEADERS = ["apps/hqrepo/public/_headers"];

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
const inline = (tag: "script" | "style" | "bootstrap"): string =>
  inlineOf(page, tag);
const hashOf = (text: string) =>
  `sha256-${crypto.createHash("sha256").update(text).digest("base64")}`;

/** The key of the raw bytes 0x00..0x1f and its fingerprint: the pair `inboxKeyFingerprint` is held to (packages/orchestrator/test/inbox.test.ts). */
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
  htmlFor: string;
  children: El[];
  listeners: Record<string, ((event: unknown) => unknown)[]>;
  addEventListener(type: string, fn: (event: unknown) => unknown): void;
  append(...children: El[]): void;
  setAttribute(): void;
  focus(): void;
  select(): void;
  setSelectionRange(): void;
}

/**
 * Just enough of a document for a page's wiring to run in Node: elements by id (the ids a page's markup has)
 * and the elements its script creates. Nothing renders; what is read back is the state a person would see.
 */
function fakeDom(ids: string[]) {
  const make = (id = ""): El => ({
    id,
    hidden: false,
    disabled: false,
    checked: false,
    textContent: "",
    value: "",
    action: "",
    className: "",
    htmlFor: "",
    children: [],
    listeners: {},
    addEventListener(type, fn) {
      (this.listeners[type] ??= []).push(fn);
    },
    append(...c) {
      this.children.push(...c);
    },
    setAttribute() {},
    focus() {},
    select() {},
    setSelectionRange() {},
  });
  const els = new Map(ids.map((id) => [id, make(id)]));
  const created: El[] = [];
  return {
    el: (id: string) => els.get(id)!,
    created,
    document: {
      getElementById: (id: string) => els.get(id) ?? null,
      createElement: () => {
        const e = make();
        created.push(e);
        return e;
      },
      execCommand: () => false,
    },
    /** What the page's listeners of `type` on `id` do, awaited. */
    fire: async (id: string, type: string, event: unknown = {}) => {
      for (const fn of els.get(id)!.listeners[type] ?? []) await fn(event);
    },
  };
}

/** Run a page's script with a document and a location, as a browser would, then `then`; the globals are put back. */
async function runWired(
  script: string,
  dom: ReturnType<typeof fakeDom>,
  where: { hash?: string; search?: string; pathname?: string },
  /** What the person does once the page has loaded: the globals stay in place until it is done. */
  then: () => Promise<void> | void = () => undefined,
  /** True once the page has done what `then` reads: its key work runs on other threads, and a busy machine is slow at it. */
  loaded: () => boolean = () => true,
): Promise<void> {
  const g = globalThis as unknown as Record<string, unknown>;
  const saved = ["document", "location", "history"].map(
    (k) => [k, g[k], k in g] as const,
  );
  g.document = dom.document;
  g.location = {
    hash: where.hash ?? "",
    search: where.search ?? "",
    pathname: where.pathname ?? "/",
    origin: "https://pages.example.com",
  };
  g.history = { replaceState: () => undefined };
  try {
    new Function(script)();
    // The script's own promises (the fingerprint, the support check) settle.
    // One that never does is left to what `then` expects.
    const until = Date.now() + 4000;
    do await new Promise((r) => setTimeout(r, 30));
    while (!loaded() && Date.now() < until);
    await then();
  } finally {
    for (const [k, v, had] of saved) {
      if (had) g[k] = v;
      else delete g[k];
    }
  }
}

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

  it("fingerprints a key as the engine does: the first 10 bytes of sha256 over the raw key, five groups of four hex digits", async () => {
    new Function(inline("script"))();
    const { fingerprint } = (
      globalThis as unknown as {
        __seal: { fingerprint: (publicKey: string) => Promise<string> };
      }
    ).__seal;
    expect(await fingerprint(VECTOR_KEY)).toBe(VECTOR_FINGERPRINT);
    expect(inboxKeyFingerprint(VECTOR_KEY)).toBe(VECTOR_FINGERPRINT);
    // The same on keys the engine really makes, and on random ones.
    const made = await sealingKeyFromSeed(await seedFrom("a fingerprint seed"));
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

  it("carries the same fingerprint function as the App page", () => {
    const fn = (html: string) => {
      const script = inlineOf(html, "script");
      const start = script.indexOf("async function fingerprint");
      return script.slice(start, script.indexOf("\n}\n", start) + 3);
    };
    expect(fn(page).length).toBeGreaterThan(200);
    expect(fn(page)).toBe(fn(read("apps/hqrepo/public/app/index.html")));
  });

  it("shows the key's fingerprint and seals nothing until the person ticks that it matches", async () => {
    const ids = [
      "err",
      "result",
      "broken",
      "form",
      "for",
      "fields",
      "seal",
      "nosupport",
      "check",
      "fp",
      "match",
      "out",
      "copied",
      "copy",
      "intro",
      "how",
    ];
    const dom = fakeDom(ids);
    dom.el("check").hidden = true;
    dom.el("match").disabled = true;
    await runWired(
      inline("script"),
      dom,
      { hash: `#k=${VECTOR_KEY}&n=npmToken,ghcrPullToken` },
      async () => {
        // The fingerprint is on the page, above the fields, and the box is there to be ticked.
        expect(dom.el("check").hidden).toBe(false);
        expect(dom.el("fp").textContent).toBe(VECTOR_FINGERPRINT);
        expect(dom.el("match").disabled).toBe(false);
        expect(dom.el("match").checked).toBe(false);
        // Seal waits for the tick, and a submit without it seals nothing.
        expect(dom.el("seal").disabled).toBe(true);
        const [first] = dom.created.filter((e) => e.id === "v-npmToken");
        first!.value = "tok";
        await dom.fire("form", "submit", { preventDefault: () => undefined });
        expect(dom.el("out").value).toBe("");
        expect(dom.el("result").hidden).toBe(true);
        expect(dom.el("err").textContent).toMatch(
          /Compare the fingerprint with the one your agent or the run printed/,
        );
        expect(first!.value).toBe("tok");
        // Ticked: Seal is enabled, and the sealed text opens with the key the fingerprint names.
        dom.el("match").checked = true;
        await dom.fire("match", "change");
        expect(dom.el("seal").disabled).toBe(false);
        await dom.fire("form", "submit", { preventDefault: () => undefined });
        expect(dom.el("out").value).toMatch(
          /^v1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/,
        );
        expect(first!.value).toBe("");
        expect(dom.el("result").hidden).toBe(false);
        // Unticked again before another try: Seal is off again.
        dom.el("match").checked = false;
        await dom.fire("match", "change");
        expect(dom.el("seal").disabled).toBe(true);
      },
      () => !dom.el("match").disabled,
    );
  });

  it("a link with no key, or a key of the wrong shape, shows no form and no fingerprint", async () => {
    for (const hash of ["", "#n=npmToken", `#k=short&n=npmToken`]) {
      const dom = fakeDom([
        "err",
        "result",
        "broken",
        "form",
        "for",
        "fields",
        "seal",
        "nosupport",
        "check",
        "fp",
        "match",
        "out",
        "copied",
        "copy",
        "intro",
        "how",
      ]);
      dom.el("check").hidden = true;
      await runWired(inline("script"), dom, { hash });
      expect({ hash, check: dom.el("check").hidden }).toEqual({
        hash,
        check: true,
      });
      expect(dom.el("broken").hidden).toBe(false);
      expect(dom.el("form").hidden).toBe(true);
    }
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
    // No address of any site is in the page: it opens nothing and sends nothing.
    expect(page.match(/https?:\/\/[^\s"'<>)]+/gi) ?? []).toEqual([]);
    // The one thing that leaves the page is the sealed text, on the clipboard, when the person taps Copy.
    expect(script.match(/navigator\.\w+/g)).toEqual(["navigator.clipboard"]);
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
    // The fields in the markup are the sealed text, which nobody types into, and the box that says the
    // fingerprint was compared.
    expect(page.match(/<(?:input|textarea)\b[^>]*>/g)).toEqual([
      '<input id="match" type="checkbox" disabled autocomplete="off" autocapitalize="off" spellcheck="false">',
      '<textarea id="out" readonly rows="5">',
    ]);
    expect(inline("style")).not.toMatch(
      /font-size:\s*(?:[0-9]|1[0-5])(?:\.\d+)?px/,
    );
  });

  it("shows only the sealed text once it has sealed: the form, the intro and how it works are hidden", () => {
    // How it works is an explanation, not a list of steps still to do: after sealing, it would read as work left.
    expect(page).toContain("<h2>How it works</h2>");
    expect(page).not.toMatch(/<h2>(?:Next steps|What happens)<\/h2>/);
    expect(inline("script")).toContain(
      'for (const id of ["form", "intro", "how"]) $(id).hidden = true;',
    );
    for (const id of ["intro", "how"]) expect(page).toContain(`id="${id}"`);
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
      "paste the sealed text to your own agent or workflow only",
      "never leave this browser unsealed",
      "no network request",
      "works once",
      "This matches what my agent or the run printed.",
      "Paste it only to your own agent or workflow.",
      "Anyone who can read where you paste it can read what you sealed, if the key above is not yours.",
      "The run log of a public repository is readable by anyone",
    ]) {
      expect(page).toContain(needed);
    }
    // The claims that made a sealed text sound harmless are gone: it opens for whoever holds the key in the link.
    expect(page).not.toMatch(/safe to paste|is not a secret/i);
  });
});
