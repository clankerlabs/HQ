/**
 * What the base image installs is named by an exact version, and the image bakes no blanket sudo rule.
 *
 * The three coding agents are Claude Code, Codex (both `pnpm add --global`, below) and the Antigravity
 * CLI, which Google ships as a tarball: its one pin file (`images/base/antigravity.pin.json`) names the
 * version, the URL and the SHA-512 per architecture, and the Dockerfile checks the SHA-512 before it
 * installs the binary.
 *
 * Every `pnpm add --global` spec is `name@x.y.z` or `name@${ARG}` where that ARG defaults to
 * an exact version, so a rebuild cannot pick up whatever the registry serves that day. The
 * developer's sudo rule is written by the entrypoint from FACTORY_SUDO; an image that carried
 * `NOPASSWD:ALL` would give it to every container that starts without the setting.
 */
import * as fs from "node:fs";
import * as path from "node:path";

const DOCKERFILE = fs.readFileSync(
  path.resolve(__dirname, "../images/base/Dockerfile"),
  "utf8",
);
const EXACT = /^\d+\.\d+\.\d+$/;
const PIN = JSON.parse(
  fs.readFileSync(
    path.resolve(__dirname, "../images/base/antigravity.pin.json"),
    "utf8",
  ),
) as {
  version: string;
  amd64: { url: string; sha512: string };
  arm64: { url: string; sha512: string };
};
/** The Dockerfile's instructions with their line continuations joined. */
const INSTRUCTIONS = DOCKERFILE.replace(/\\\n/g, " ").split("\n");

/** The RUN instructions that install globally, with their line continuations joined. */
function installs(): string[] {
  const joined = DOCKERFILE.replace(/\\\n/g, " ");
  return joined.split("\n").filter((l) => l.includes("pnpm add --global"));
}

describe("base image pins", () => {
  const args = Object.fromEntries(
    [...DOCKERFILE.matchAll(/^ARG (\w+)=(\S+)$/gm)].map((m) => [m[1]!, m[2]!]),
  );

  it("finds the global installs (not vacuous)", () => {
    expect(installs().length).toBeGreaterThanOrEqual(4);
  });

  it("names every globally installed package by an exact version", () => {
    const bad: string[] = [];
    for (const line of installs()) {
      const afterAdd = (line.split("pnpm add --global")[1] ?? "").split(
        "&&",
      )[0]!;
      const specs = [
        ...afterAdd.matchAll(/"?((?:@[\w.-]+\/)?[\w.-]+)@([^\s"]+)"?/g),
      ];
      expect(specs.length).toBeGreaterThan(0);
      for (const [, name, ver] of specs) {
        const arg = /^\$\{(\w+)\}$/.exec(ver ?? "");
        const value = arg ? args[arg[1]!] : ver;
        if (!value || !EXACT.test(value)) bad.push(`${name}@${ver}`);
      }
    }
    expect(bad).toEqual([]);
  });

  it("pins the package manager the installs run on", () => {
    expect(args.PNPM_VERSION).toMatch(EXACT);
  });

  it("bakes no passwordless sudo rule for the developer", () => {
    expect(DOCKERFILE).not.toMatch(/NOPASSWD/);
  });

  it("pins the three coding agents: Claude Code and Codex by exact version, Antigravity by its pin file", () => {
    expect(args.CLAUDE_CODE_VERSION).toMatch(EXACT);
    expect(args.CODEX_VERSION).toMatch(EXACT);
    expect(args.CLAUDE_AGENT_ACP_VERSION).toMatch(EXACT);
    expect(args.CODEX_ACP_VERSION).toMatch(EXACT);
    expect(PIN.version).toMatch(EXACT);
    for (const arch of ["amd64", "arm64"] as const) {
      const entry = PIN[arch];
      // Google's release bucket, the exact file of this version, and a full SHA-512.
      expect(entry.url).toMatch(
        /^https:\/\/storage\.googleapis\.com\/antigravity-public\/antigravity-cli\/\d+\.\d+\.\d+-\d+\/[\w-]+\/cli_linux_\w+\.tar\.gz$/,
      );
      expect(entry.url).toContain(`/${PIN.version}-`);
      expect(entry.sha512).toMatch(/^[0-9a-f]{128}$/);
    }
    expect(PIN.amd64.sha512).not.toBe(PIN.arm64.sha512);
  });

  it("installs agy from the pin file: the architecture's own entry, the SHA-512 checked before the install, as /usr/local/bin/agy", () => {
    const run = INSTRUCTIONS.filter(
      (l) => l.startsWith("RUN ") && l.includes("/usr/local/bin/agy"),
    );
    expect(run).toHaveLength(1);
    const line = run[0]!;
    expect(DOCKERFILE).toMatch(
      /^COPY images\/base\/antigravity\.pin\.json \/opt\/factory\/antigravity\.pin\.json$/m,
    );
    expect(line).toContain("dpkg --print-architecture");
    // Every read of the pin is `jq -e`: an architecture the pin has no entry for (or a missing field)
    // is a null, and `-e` turns a null into a failed build rather than a download of the URL "null".
    const reads = line.match(/jq [^ ]+ /g) ?? [];
    expect(reads).toHaveLength(3);
    for (const r of reads) expect(r).toMatch(/^jq -er /);
    expect(line).toMatch(
      /jq -er '\.version' \/opt\/factory\/antigravity\.pin\.json/,
    );
    expect(line).toMatch(/\.\[\$a\]\.url/);
    expect(line).toMatch(/\.\[\$a\]\.sha512/);
    const check = line.indexOf("sha512sum -c -");
    expect(check).toBeGreaterThan(line.indexOf("curl "));
    expect(check).toBeLessThan(line.indexOf("tar -xzf"));
    expect(check).toBeLessThan(line.indexOf("install -m 0755"));
    // Only the one binary is taken out of the archive.
    expect(line).toMatch(
      /tar -xzf \/tmp\/agy\.tar\.gz -C \/tmp\/agy antigravity /,
    );
    // It runs as the developer and as root before the layer is kept.
    expect(line).toMatch(/setpriv --reuid=developer .*agy --version/);
    expect(line).toMatch(/&& agy --version \| grep -F "\$version"/);
  });

  it("never runs a download: no `curl | sh`, no installer script, in any instruction", () => {
    const bad = INSTRUCTIONS.filter(
      (l) =>
        /\|\s*(sudo\s+)?(ba|z|da)?sh\b/.test(l) ||
        /antigravity\.google\/cli\/install\.sh/.test(l) ||
        /\bagy install\b/.test(l),
    );
    expect(bad.map((l) => l.slice(0, 100))).toEqual([]);
  });

  it("names no moving target for agy: no manifest URL, no `latest`, in any instruction", () => {
    const bad = INSTRUCTIONS.filter(
      (l) =>
        /run\.app\/manifests/.test(l) ||
        (/\bagy\b|antigravity/i.test(l) &&
          /\blatest\b/i.test(l) &&
          !l.trimStart().startsWith("#")),
    );
    expect(bad.map((l) => l.slice(0, 100))).toEqual([]);
  });

  it("turns the CLI's own background updater off, so a pinned image stays pinned", () => {
    expect(DOCKERFILE).toMatch(/^ENV AGY_CLI_DISABLE_AUTO_UPDATE=true$/m);
  });
});
