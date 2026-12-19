/**
 * The shared secret-value masker and the ssh output path through it.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  MASK_MIN,
  MASK_TOKEN,
  createMasker,
  maskFragments,
  sharedMasker,
} from "../src/providers/secrets/mask.js";
import { maskInCi } from "../src/providers/secrets/types.js";
import { defaultSshRunner } from "../src/transport/ssh.js";

const VALUE = "s3cr3t-value-0123456789abcdef";

describe("createMasker", () => {
  it("stars out a held value wherever it sits in a line", () => {
    const m = createMasker([VALUE]);
    expect(m.mask(`token=${VALUE};`)).toBe(`token=${MASK_TOKEN};`);
    expect(m.mask(`${VALUE} ${VALUE}`)).toBe(`${MASK_TOKEN} ${MASK_TOKEN}`);
  });

  it("holds a multi-line value per line, trimmed, like maskInCi", () => {
    const pem = `-----BEGIN KEY-----\n  ${VALUE}  \nshort\n-----END KEY-----`;
    const m = createMasker([pem]);
    expect(m.mask(`a ${VALUE} b`)).toBe(`a ${MASK_TOKEN} b`);
    expect(m.mask("-----BEGIN KEY-----")).toBe(MASK_TOKEN);
    // A fragment under the minimum is never held: it would star out ordinary words.
    expect(m.mask("short")).toBe("short");
    expect(MASK_MIN).toBe(8);
    expect(maskFragments("1234567")).toEqual([]);
    expect(maskFragments("12345678")).toEqual(["12345678"]);
  });

  it("also holds the JSON-escaped form a wrangler.json line carries", () => {
    const withQuote = 'pa"ss-word-1234567';
    const m = createMasker([withQuote]);
    expect(m.mask(`{"a":${JSON.stringify(withQuote)}}`)).toBe(
      `{"a":"${MASK_TOKEN}"}`,
    );
  });

  it("masks the longer of two overlapping values whole", () => {
    const m = createMasker(["abcdefgh", "abcdefghijkl"]);
    expect(m.mask("x abcdefghijkl y")).toBe(`x ${MASK_TOKEN} y`);
  });

  it("wrapLog masks each line before it is handed on", () => {
    const seen: string[] = [];
    createMasker([VALUE]).wrapLog((l) => seen.push(l))(`leak ${VALUE}`);
    expect(seen).toEqual([`leak ${MASK_TOKEN}`]);
  });

  it("maskInCi feeds the shared masker outside CI too", () => {
    const v = "another-shared-value-9876543210";
    maskInCi([v]);
    expect(sharedMasker.mask(`x ${v}`)).toBe(`x ${MASK_TOKEN}`);
  });
});

describe("the ssh runner's log passes the shared masker", () => {
  const dirs: string[] = [];
  const oldPath = process.env.PATH;
  afterEach(() => {
    process.env.PATH = oldPath;
    for (const d of dirs.splice(0))
      fs.rmSync(d, { recursive: true, force: true });
  });

  /** A stand-in `ssh` that prints `chunks` (split mid-value) and exits 0. */
  function fakeSsh(script: string): void {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fake-ssh-"));
    dirs.push(dir);
    fs.writeFileSync(
      path.join(dir, "ssh"),
      `#!/bin/sh\ncat >/dev/null\n${script}\n`,
      {
        mode: 0o755,
      },
    );
    process.env.PATH = `${dir}:${oldPath}`;
  }

  it("stars out a value the remote prints, even when a chunk boundary splits it", async () => {
    sharedMasker.add([VALUE]);
    const half = Math.floor(VALUE.length / 2);
    fakeSsh(
      [
        `printf 'deploy ok key=${VALUE.slice(0, half)}'`,
        "sleep 0.2",
        `printf '${VALUE.slice(half)} done\\nsecond ${VALUE}\\n'`,
        `printf 'err ${VALUE}\\n' >&2`,
      ].join("\n"),
    );
    const lines: string[] = [];
    await defaultSshRunner.run(
      {
        host: "h",
        user: "u",
        privateKey: "k",
        hostKey: {
          alias: "h",
          line: "h ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIA",
        },
      },
      "true",
      { log: (l) => lines.push(l) },
    );
    expect(lines.length).toBeGreaterThanOrEqual(3);
    for (const l of lines) expect(l).not.toContain(VALUE);
    expect(lines).toContain(`deploy ok key=${MASK_TOKEN} done`);
    expect(lines).toContain(`second ${MASK_TOKEN}`);
    expect(lines).toContain(`err ${MASK_TOKEN}`);
  });

  it("keeps the returned output exactly as the host wrote it", async () => {
    sharedMasker.add([VALUE]);
    fakeSsh(`printf '${VALUE}\\n'`);
    const out = await defaultSshRunner.run(
      {
        host: "h",
        user: "u",
        privateKey: "k",
        hostKey: {
          alias: "h",
          line: "h ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIA",
        },
      },
      "true",
      { log: () => undefined },
    );
    expect(out).toBe(`${VALUE}\n`);
  });
});
