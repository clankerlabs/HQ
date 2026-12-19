/**
 * What the images install is named by an exact version, and the image bakes no blanket sudo rule.
 *
 * The three coding agents are Claude Code, Codex (both `pnpm add --global` in their Features) and the
 * Antigravity CLI, which Google ships as a tarball: its entry of the Feature's pin file
 * (`files.antigravity` of `images/features/src/antigravity/sources.json`) names the version, the URL
 * and the SHA-512 per architecture, and the Feature checks the SHA-512 before it installs the binary.
 *
 * Every `pnpm add --global` spec of the base or of a Feature is `name@x.y.z` or `name@${VAR}` where
 * VAR is an option of the Feature whose default is an exact version, so a rebuild cannot pick up
 * whatever the registry serves that day. The developer's sudo rule is written by the entrypoint from
 * FACTORY_SUDO; an image that carried `NOPASSWD:ALL` would give it to every container that starts
 * without the setting.
 */
import * as fs from "node:fs";
import * as path from "node:path";

const ROOT = path.resolve(__dirname, "..");
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), "utf8");
const DOCKERFILE = read("images/base/Dockerfile");
const FEATURES_DIR = "images/features/src";
const FEATURES = fs.readdirSync(path.join(ROOT, FEATURES_DIR)).sort();
const EXACT = /^\d+\.\d+\.\d+$/;

interface FeatureJson {
  options?: Record<string, { type: string; default: string | boolean }>;
  containerEnv?: Record<string, string>;
}
const feature = (name: string): FeatureJson =>
  JSON.parse(read(`${FEATURES_DIR}/${name}/devcontainer-feature.json`));
const script = (name: string): string =>
  read(`${FEATURES_DIR}/${name}/install.sh`);
const PIN = (
  JSON.parse(read(`${FEATURES_DIR}/antigravity/sources.json`)) as {
    files: {
      antigravity: {
        version: string;
        amd64: { url: string; sha512: string };
        arm64: { url: string; sha512: string };
      };
    };
  }
).files.antigravity;
/** A script's instructions with their line continuations joined. */
const joined = (text: string): string[] =>
  text.replace(/\\\n/g, " ").split("\n");

/** Every `pnpm add --global` of the Dockerfile and the Features, as [where, specs]. */
function installs(): { where: string; specs: string[]; feature?: string }[] {
  const out: { where: string; specs: string[]; feature?: string }[] = [];
  const sources: [string, string, string?][] = [
    ["images/base/Dockerfile", DOCKERFILE],
    ...FEATURES.map((f): [string, string, string] => [
      `${FEATURES_DIR}/${f}/install.sh`,
      script(f),
      f,
    ]),
  ];
  for (const [where, text, feat] of sources)
    for (const line of joined(text).filter((l) =>
      l.includes("pnpm add --global"),
    )) {
      const after = line.split("pnpm add --global")[1]!.split("&&")[0]!;
      out.push({
        where,
        ...(feat ? { feature: feat } : {}),
        specs: [...after.matchAll(/"((?:@[\w.-]+\/)?[\w.-]+@[^\s"]+)"/g)].map(
          (m) => m[1]!,
        ),
      });
    }
  return out;
}

describe("image pins", () => {
  const args = Object.fromEntries(
    [...DOCKERFILE.matchAll(/^ARG (\w+)=(\S+)$/gm)].map((m) => [m[1]!, m[2]!]),
  );

  it("finds the global installs (not vacuous)", () => {
    expect(installs().length).toBeGreaterThanOrEqual(6);
    for (const i of installs()) expect(i.specs.length).toBeGreaterThan(0);
  });

  it("names every globally installed package by an exact version", () => {
    const bad: string[] = [];
    for (const { where, specs, feature: name } of installs())
      for (const spec of specs) {
        const [pkg, ver] = [
          spec.slice(0, spec.lastIndexOf("@")),
          spec.slice(spec.lastIndexOf("@") + 1),
        ];
        const variable = /^\$\{(\w+)\}$/.exec(ver);
        let value: string | undefined = ver;
        if (variable) {
          // A Feature's option reaches install.sh as the upper-case variable of its name, which
          // the script reads into a variable of its own (`version="${VERSION:?...}"`).
          const options = name ? (feature(name).options ?? {}) : {};
          const env =
            name === undefined
              ? variable[1]
              : new RegExp(`^${variable[1]}="\\$\\{(\\w+)[:}]`, "m").exec(
                  script(name),
                )?.[1];
          const option = Object.entries(options).find(
            ([k]) => k.toUpperCase() === env,
          );
          value = option ? String(option[1].default) : args[variable[1]!];
        }
        if (!value || !EXACT.test(value)) bad.push(`${where}: ${pkg}@${ver}`);
      }
    expect(bad).toEqual([]);
  });

  it("pins the package manager the installs run on", () => {
    expect(args.PNPM_VERSION).toMatch(EXACT);
  });

  it("bakes no passwordless sudo rule for the developer", () => {
    for (const text of [DOCKERFILE, ...FEATURES.map(script)])
      expect(text).not.toMatch(/NOPASSWD/);
  });

  it("pins the three coding agents: Claude Code and Codex by exact version, Antigravity by the pin file", () => {
    for (const f of ["claude-code", "codex"]) {
      const options = feature(f).options!;
      expect(options.version!.default).toMatch(EXACT);
      expect(options.acpVersion!.default).toMatch(EXACT);
    }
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

  it("keeps the library copy for every harness until a connected service serves skill:// and a live run proves the harness lists them", () => {
    // images/bin/factory-pod-library copies the connected service's library skills for every harness of
    // the pod except those on MCP_SKILL_HARNESSES, the ones that load them over the service's own MCP
    // server (the io.modelcontextprotocol/skills extension) instead. The list stays empty until all of
    // these hold: the connected service (its `clanker` entry) declares the extension and serves
    // its library as `skill://` resources; a live run shows the pinned harness listing `clanker:<slug>`
    // and dropping a removed item at its next list; and the docs name the managed setting that the Team
    // and Enterprise plans need (Claude Code says it uses the skills of a server it connects to directly
    // only when managed settings turn them on there). Dropping the copy before then takes the skills
    // away. `claude` (the CLI) and `claude-chat` (the chat's Claude Code, through the ACP adapter, which
    // carries a Claude Code of its own) read the same folder, so the CLI joins only with the chat's:
    // alone, the copy would stay and the CLI would list each skill twice.
    const script = fs.readFileSync(
      path.resolve(__dirname, "../images/bin/factory-pod-library"),
      "utf8",
    );
    const m = /^MCP_SKILL_HARNESSES="([^"]*)"$/m.exec(script);
    expect(m).not.toBeNull();
    const list = m![1]!.split(" ").filter(Boolean);
    expect(list).toEqual([]);
    if (list.includes("claude")) expect(list).toContain("claude-chat");
  });

  it("pins a Claude Code that opens MCP with server/discover, and its recorded requests are of that version", () => {
    // Claude Code 2.1.331 and later open an MCP server with server/discover (the per-request revision), never initialize;
    // apps/gateway/test/mcp.test.mjs replays what the pinned version sends, so the two move together.
    const claudeVersion = feature("claude-code").options!.version!
      .default as string;
    const at = (v: string) => v.split(".").map(Number);
    const [major, minor, patch] = at(claudeVersion);
    expect(
      major! > 2 ||
        (major === 2 && (minor! > 1 || (minor === 1 && patch! >= 331))),
    ).toBe(true);
    const recorded = fs
      .readFileSync(
        path.resolve(
          __dirname,
          "../apps/gateway/test/fixtures/mcp-clients/claude-code.jsonl",
        ),
        "utf8",
      )
      .split("\n")
      .filter(Boolean)
      .map(
        (l) =>
          (
            JSON.parse(l) as {
              params: {
                _meta: Record<string, { name?: string; version?: string }>;
              };
            }
          ).params._meta["io.modelcontextprotocol/clientInfo"]!,
      );
    expect(recorded.length).toBeGreaterThan(0);
    for (const info of recorded) {
      expect(info.name).toBe("claude-code");
      expect(info.version).toBe(claudeVersion);
    }
  });

  it("installs agy from the Feature's pin file: the architecture's own entry, the SHA-512 checked before the install, as /usr/local/bin/agy", () => {
    const text = script("antigravity");
    expect(text).toContain("dpkg --print-architecture");
    // Every read of the pin is `jq -e`: an architecture the pin has no entry for (or a missing field)
    // is a null, and `-e` turns a null into a failed build rather than a download of the URL "null".
    const reads = text.match(/jq [^ ]+ /g) ?? [];
    expect(reads).toHaveLength(3);
    for (const r of reads) expect(r).toMatch(/^jq -er /);
    expect(text).toMatch(/jq -er '\.files\.antigravity\.version' "\$pin"/);
    expect(text).toMatch(/\.files\.antigravity\[\$a\]\.url/);
    expect(text).toMatch(/\.files\.antigravity\[\$a\]\.sha512/);
    const check = text.indexOf("sha512sum -c -");
    expect(check).toBeGreaterThan(text.indexOf("curl "));
    expect(check).toBeLessThan(text.indexOf("tar -xzf"));
    expect(check).toBeLessThan(text.indexOf("install -m 0755"));
    // Only the one binary is taken out of the archive, and it lands as /usr/local/bin/agy.
    expect(text).toMatch(
      /tar -xzf "\$work\/agy\.tar\.gz" -C "\$work\/agy" antigravity/,
    );
    expect(text).toContain("/usr/local/bin/agy");
    // It runs as the developer and as root before the layer is kept.
    expect(text).toMatch(/setpriv --reuid="\$user" .*agy --version/s);
    expect(text).toMatch(
      /^AGY_CLI_DISABLE_AUTO_UPDATE=true agy --version \| grep -F "\$version"$/m,
    );
  });

  it("never runs a download: no `curl | sh`, no installer script, in any instruction", () => {
    const bad = [DOCKERFILE, ...FEATURES.map(script)]
      .flatMap(joined)
      .filter(
        (l) =>
          !l.trimStart().startsWith("#") &&
          (/\|\s*(sudo\s+)?(ba|z|da)?sh\b/.test(l) ||
            /antigravity\.google\/cli\/install\.sh/.test(l) ||
            /\bagy install\b/.test(l)),
      );
    expect(bad.map((l) => l.slice(0, 100))).toEqual([]);
  });

  it("names no moving target for agy: no manifest URL, no `latest`, in any instruction", () => {
    const bad = [DOCKERFILE, script("antigravity")]
      .flatMap(joined)
      .filter(
        (l) =>
          !l.trimStart().startsWith("#") &&
          (/run\.app\/manifests/.test(l) ||
            (/\bagy\b|antigravity/i.test(l) && /\blatest\b/i.test(l))),
      );
    expect(bad.map((l) => l.slice(0, 100))).toEqual([]);
  });

  it("turns the CLI's own background updater off, so a pinned image stays pinned", () => {
    expect(feature("antigravity").containerEnv).toMatchObject({
      AGY_CLI_DISABLE_AUTO_UPDATE: "true",
    });
    expect(DOCKERFILE).toMatch(/^ENV AGY_CLI_DISABLE_AUTO_UPDATE=true$/m);
  });
});
