/**
 * mail/service.mjs is GENERATED from src/mail/service/ and committed (the
 * `MailService` component uploads it). This rebuilds it in memory with the
 * same script and requires the committed bytes to match, like a golden.
 * `UPDATE_GOLDEN=1` rewrites the file.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { spawnSync } from "node:child_process";

const ROOT = path.resolve(__dirname, "..");
const SCRIPT = path.join(ROOT, "scripts", "build-mail-service.mjs");
const OUTPUT = path.join(ROOT, "mail", "service.mjs");

function node(args: string[], input?: string) {
  const r = spawnSync(process.execPath, args, {
    cwd: ROOT,
    encoding: "utf8",
    input,
    maxBuffer: 16 * 1024 * 1024,
  });
  if (r.status !== 0)
    throw new Error(`node ${args.join(" ")} failed:\n${r.stderr}`);
  return r.stdout;
}

describe("mail/service.mjs", () => {
  it("is byte-identical to a fresh build of src/mail/service/entry.ts", () => {
    if (process.env.UPDATE_GOLDEN) node([SCRIPT]);
    const fresh = node([SCRIPT, "--stdout"]);
    const committed = fs.readFileSync(OUTPUT, "utf8");
    expect(committed).toBe(fresh);
  });

  it("imports only cloudflare:email, exports the Worker and the Durable Object class, and names no host but its vendors", () => {
    const text = fs.readFileSync(OUTPUT, "utf8");
    const imports = [...text.matchAll(/^import .* from "([^"]+)";$/gm)].map(
      (m) => m[1],
    );
    expect(imports).toEqual(["cloudflare:email"]);
    expect(text).not.toMatch(/\brequire\(|node:/);
    expect(text).toMatch(
      /export \{\s*MailClientObject,\s*entry_default as default\s*\};/,
    );
    // The only hosts it names are its vendors, never an owner's.
    const hosts = new Set(
      [...text.matchAll(/https?:\/\/([a-z0-9-]+(?:\.[a-z0-9-]+)+)/gi)].map(
        (m) => m[1]!.toLowerCase(),
      ),
    );
    expect([...hosts].sort()).toEqual([
      "api.postmarkapp.com",
      "api.resend.com",
      "challenges.cloudflare.com",
    ]);
  });

  it("runs: the bundle, with a stand-in for the runtime module, answers health and builds its object", () => {
    const text = fs
      .readFileSync(OUTPUT, "utf8")
      .replace(
        'import { EmailMessage } from "cloudflare:email";',
        "class EmailMessage { constructor(f, t, r) { this.from = f; this.to = t; this.raw = r; } }",
      );
    const probe = `
      ${text.replace(/export \{[\s\S]*\};\s*$/, "")}
      const res = await entry_default.fetch(new Request("https://svc/v1/health"), {});
      const kit = await entry_default.fetch(new Request("https://svc/v1/kit.js"), {});
      const obj = new MailClientObject({ storage: {} }, {});
      console.log(JSON.stringify({ status: res.status, body: await res.json(), kit: kit.headers.get("content-type"), alarm: typeof obj.alarm }));
    `;
    const out = JSON.parse(node(["--input-type=module", "-"], probe));
    expect(out).toEqual({
      status: 200,
      body: { ok: true, v: 1 },
      kit: "application/javascript; charset=utf-8",
      alarm: "function",
    });
  });
});
