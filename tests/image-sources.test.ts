/**
 * Every download the images make is named in ONE pin file, `images/sources.json` (URL, checksum,
 * architectures), and `hq egress hosts` computes the hosts a build reaches from it. That holds only if
 * nothing downloads from anywhere else:
 *
 *   - a Dockerfile names no URL the pin file does not hold (a loopback address, such as the gateway's
 *     health check, is no download), and the base image's names none at all: it reads them from the
 *     pin file with `jq`;
 *   - the scripts the engine writes and runs on a server (the apt repositories, the first boot, the
 *     converge) name no URL the pin file does not hold: they read theirs from its `server` part;
 *   - a script the images carry (images/bin, images/lib, the entrypoint) downloads nothing (a `curl`
 *     or `wget` that writes a file or feeds a shell) from a literal URL the pin file does not hold;
 *   - those scripts and the gateway's own code call only the hosts the pin file lists for them
 *     (`runtime.base`, `runtime.gateway`, `runtime.tools`), and every host listed there is still called (a stale
 *     entry is a host an allowlist opens for nothing). `runtime.pages` are pages the gateway sends a person's
 *     browser to: no host reaches one, so `hq egress hosts` does not list them.
 *
 * A URL whose host is not literal (`https://$host`, `https://<login>`) is the caller's to fill and
 * is not a download of the image; names reserved for examples and tests (RFC 2606, RFC 6761) and
 * for private use (`.internal`, such as the gateway's in-process `board.internal`) are never real hosts.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { ROOT, read } from "./helpers/repository.ts";
import {
  DOCKER_APT_KEY_FINGERPRINT,
  TAILSCALE_APT_KEY_FINGERPRINT,
} from "../packages/orchestrator/src/host/apt-sources.ts";
import {
  ENGINE_SOURCES,
  readImageSources,
  serverSourceUrls,
  sourceUrls,
} from "../packages/orchestrator/src/egress/sources.ts";

const SOURCES = readImageSources(ROOT);
const PINNED = new Set(
  [...sourceUrls(SOURCES), ...serverSourceUrls(SOURCES)].map((s) => s.url),
);

/** Every file under `dir` (relative to the root), recursively. */
function files(dir: string): string[] {
  return fs
    .readdirSync(path.join(ROOT, dir), { withFileTypes: true })
    .flatMap((e) =>
      e.isDirectory()
        ? files(path.join(dir, e.name))
        : [path.join(dir, e.name).split(path.sep).join("/")],
    );
}

/** Every Dockerfile of the repository, outside dependencies. */
function dockerfiles(dir = "."): string[] {
  return fs
    .readdirSync(path.join(ROOT, dir), { withFileTypes: true })
    .flatMap((e) => {
      const rel = path.join(dir, e.name).split(path.sep).join("/");
      if (e.isDirectory())
        return ["node_modules", ".git", "dist"].includes(e.name)
          ? []
          : dockerfiles(rel);
      return e.name === "Dockerfile" || /^Dockerfile\.[^.]+$/.test(e.name)
        ? e.name.endsWith(".dockerignore")
          ? []
          : [rel]
        : [];
    });
}

const URL_PATTERN = /\bhttps?:\/\/[^\s"'`)<>{}\\]+/g;

/** The URLs of a Dockerfile the pin file does not hold, as `<line>  <url>` (a loopback address is no download). */
function unpinned(text: string): string[] {
  const out: string[] = [];
  text.split("\n").forEach((line, i) => {
    for (const [url] of line.matchAll(URL_PATTERN))
      if (!PINNED.has(url) && isDownloadHost(url)) out.push(`${i + 1}  ${url}`);
  });
  return out;
}

/** The lines of a shell script with their continuations joined, each with the number of its first line. */
function shellLines(text: string): { n: number; line: string }[] {
  const out: { n: number; line: string }[] = [];
  let first = 0;
  let acc = "";
  text.split("\n").forEach((raw, i) => {
    if (acc === "") first = i + 1;
    if (raw.endsWith("\\")) {
      acc += raw.slice(0, -1) + " ";
      return;
    }
    out.push({ n: first, line: acc + raw });
    acc = "";
  });
  if (acc !== "") out.push({ n: first, line: acc });
  return out;
}

/**
 * The downloads of a shell script the pin file does not hold, as `<line>  <url>`: a `curl` that writes
 * a file (`-o`, `-O`, `--output`, `--remote-name`) or a `wget`, or either piped into a shell, whose URL
 * is literal. A URL in a variable is the caller's (a gateway endpoint, a key server), not a download
 * of the image; the host-level check below holds what such a script may call.
 */
function unpinnedDownloads(text: string): string[] {
  const out: string[] = [];
  for (const { n, line } of shellLines(text)) {
    if (/^\s*#/.test(line)) continue;
    const curlWrites =
      /\bcurl\b/.test(line) &&
      /\s(-[A-Za-z]*[oO]\b|--output\b|--remote-name)/.test(line);
    const wget = /\bwget\b/.test(line);
    const toShell =
      /\b(curl|wget)\b/.test(line) &&
      /\|\s*(sudo\s+)?(env\s+\S+\s+)?(ba|da|z|k)?sh\b/.test(line);
    if (!curlWrites && !wget && !toShell) continue;
    for (const [url] of line.matchAll(URL_PATTERN))
      if (!PINNED.has(url) && isDownloadHost(url)) out.push(`${n}  ${url}`);
  }
  return out;
}

/** A URL whose host is a literal, real name (`http://127.0.0.1:$port` and `https://$host` are not). */
function isDownloadHost(url: string): boolean {
  let host: string;
  try {
    host = new URL(url).hostname;
  } catch {
    return false;
  }
  return !notAHost(host);
}

/** A name that is this machine, or one reserved for examples and tests. */
function notAHost(host: string): boolean {
  return (
    host === "localhost" ||
    /\.(localhost|test|example|invalid|internal)$/.test(host) ||
    /(^|\.)example\.(com|net|org)$/.test(host) ||
    /^127\./.test(host)
  );
}

/**
 * The literal host names `text` calls: a URL whose host is followed by the end, `/`, `:`, `?` or `$` (so
 * `https://$host`, `https://app.<zone>` and a regular expression are not read as one), with a dot in it.
 */
function literalHosts(text: string): string[] {
  const out = new Set<string>();
  for (const m of text.matchAll(
    /\bhttps?:\/\/([A-Za-z0-9.-]+)(?=$|[/:?$\s"'`)])/gm,
  )) {
    const host = m[1]!.toLowerCase();
    if (!host.includes(".") || host.endsWith(".") || notAHost(host)) continue;
    out.add(host);
  }
  return [...out].sort();
}

describe("images/sources.json is the one place a download is named", () => {
  const found = dockerfiles();

  it("finds the Dockerfiles (not vacuous)", () => {
    assert.deepEqual(
      ["apps/gateway/Dockerfile", "images/base/Dockerfile"].filter(
        (x) => !found.includes(x),
      ),
      [],
    );
  });

  it("no Dockerfile names a URL the pin file does not hold", () => {
    const bad = found.flatMap((file) =>
      unpinned(read(file)).map((u) => `${file}:${u}`),
    );
    assert.deepEqual(bad, []);
  });

  it("refuses a new URL in a Dockerfile, and only that one (the check is not vacuous)", () => {
    const pinned = [...PINNED][0]!;
    const dockerfile = [
      "FROM node:22-bookworm-slim@sha256:" + "0".repeat(64),
      `RUN curl -fsSL -o /tmp/a "${pinned}"`,
      "RUN curl -fsSL https://downloads.vendor.io/tool-1.0.tgz | tar -xz",
      "HEALTHCHECK CMD node -e \"fetch('http://127.0.0.1:8787/healthz')\"",
    ].join("\n");
    assert.deepEqual(unpinned(dockerfile), [
      "3  https://downloads.vendor.io/tool-1.0.tgz",
    ]);
  });

  it("the engine's host scripts name no URL the pin file does not hold", () => {
    const scripts = [
      "packages/orchestrator/src/host/apt-sources.ts",
      "packages/orchestrator/src/host/cloud-init.ts",
      "packages/orchestrator/src/host/converge.ts",
      "packages/orchestrator/src/providers/machine/existing.ts",
    ];
    const bad = scripts.flatMap((file) =>
      unpinned(read(file)).map((u) => `${file}:${u}`),
    );
    assert.deepEqual(bad, []);
    // The apt repositories' script reads every URL from the pin file.
    assert.deepEqual(read(scripts[0]!).match(URL_PATTERN) ?? [], []);
  });

  it("the server's downloads are the pin file's: the apt repositories and sysbox", () => {
    // The host scripts read the file the engine is built with: this one.
    assert.deepEqual(ENGINE_SOURCES.server, SOURCES.server);
    // The engine's own table holds the base's pins; each Feature's are its own (images/features/src).
    assert.deepEqual(ENGINE_SOURCES.files, {});
    assert.deepEqual(
      serverSourceUrls(SOURCES).map((s) => s.url),
      [
        "https://download.docker.com/linux/ubuntu/gpg",
        "https://download.docker.com/linux/ubuntu",
        "https://pkgs.tailscale.com/stable/ubuntu/noble.noarmor.gpg",
        "https://pkgs.tailscale.com/stable/ubuntu",
        `https://github.com/nestybox/sysbox/releases/download/v${SOURCES.server.files.sysbox.version}/sysbox-ce_${SOURCES.server.files.sysbox.version}.linux_amd64.deb`,
      ],
    );
    // One vendor key on both: the image's (Debian) and the server's (Ubuntu) repositories.
    assert.equal(
      SOURCES.server.apt.docker.fingerprint,
      SOURCES.apt.docker!.fingerprint,
    );
    assert.equal(
      SOURCES.server.apt.tailscale.fingerprint,
      SOURCES.apt.tailscale!.fingerprint,
    );
  });

  it("no image script downloads from a literal URL the pin file does not hold", () => {
    const scripts = [
      ...files("images/bin"),
      ...files("images/lib"),
      "images/entrypoint.sh",
    ];
    const bad = scripts.flatMap((file) =>
      unpinnedDownloads(read(file)).map((u) => `${file}:${u}`),
    );
    assert.deepEqual(bad, []);
  });

  it("refuses a new download in a script, and only that (the check is not vacuous)", () => {
    const pinned = [...PINNED][0]!;
    const script = [
      "#!/bin/sh",
      "# curl -o /tmp/x https://comment.vendor.io/x is a comment",
      `curl -fsSL -o /tmp/a "${pinned}"`,
      "curl -fsSLo /tmp/x https://github.com/foo/tool/releases/download/v1/tool.tgz",
      "curl -fsSL https://get.vendor.io/install.sh | sudo sh",
      "wget -q \\",
      "  https://downloads.vendor.io/tool-1.0.tgz",
      'curl -sf --max-time 3 "https://github.com/$login.keys"',
      'curl -sS -m 30 --config - -o "$2" "$1"',
      "curl -s -o /dev/null http://127.0.0.1:8080/healthz",
    ].join("\n");
    assert.deepEqual(unpinnedDownloads(script), [
      "4  https://github.com/foo/tool/releases/download/v1/tool.tgz",
      "5  https://get.vendor.io/install.sh",
      "6  https://downloads.vendor.io/tool-1.0.tgz",
    ]);
  });

  it("the base image and every Feature read every URL from a pin file and spell none themselves", () => {
    const base = read("images/base/Dockerfile");
    assert.deepEqual(base.match(URL_PATTERN) ?? [], []);
    // The base image carries no download of the Features' (they are installed from their folders).
    const scripts = files("images/features/src").filter((f) =>
      f.endsWith("/install.sh"),
    );
    assert.ok(scripts.length > 10);
    for (const file of scripts) {
      const text = read(file);
      assert.deepEqual(
        { file, urls: text.match(URL_PATTERN) ?? [] },
        {
          file,
          urls: [],
        },
      );
      assert.deepEqual(
        {
          file,
          pins: /sources\.json/.test(text) || !/curl|wget/.test(text),
        },
        {
          file,
          pins: true,
        },
      );
    }
    const text = scripts.map(read).join("\n");
    // Each file entry and each apt repository is read by its name.
    for (const name of Object.keys(SOURCES.files))
      assert.ok(text.includes(`.files.${name}[$a].url`), text);
    for (const name of Object.keys(SOURCES.apt)) {
      assert.ok(text.includes(`'.apt.${name}.key'`), text);
      assert.ok(text.includes(`'.apt.${name}.fingerprint'`), text);
      assert.ok(text.includes(`'.apt.${name}.source'`), text);
    }
  });

  it("every server file names a checksum, and its URL is the version's", () => {
    for (const file of Object.values(SOURCES.server.files)) {
      const asset = file.amd64!;
      assert.ok(asset.url.includes(file.version), asset.url);
      assert.match((asset.sha256 ?? asset.sha512)!, /^[0-9a-f]+$/);
    }
  });

  it("every file names both architectures, each with a checksum, and each URL is the version's", () => {
    for (const [name, file] of Object.entries(SOURCES.files))
      for (const arch of ["amd64", "arm64"] as const) {
        const asset = file[arch];
        assert.deepEqual(
          { name, arch, has: asset !== undefined },
          {
            name,
            arch,
            has: true,
          },
        );
        assert.match(asset!.url, /^https:\/\//);
        assert.ok(asset!.url.includes(file.version), asset!.url);
        assert.match((asset!.sha256 ?? asset!.sha512)!, /^[0-9a-f]+$/);
      }
  });

  it("each apt key is checked against the fingerprint the engine checks on a server", () => {
    assert.equal(
      SOURCES.apt.tailscale!.fingerprint,
      TAILSCALE_APT_KEY_FINGERPRINT,
    );
    assert.equal(SOURCES.apt.docker!.fingerprint, DOCKER_APT_KEY_FINGERPRINT);
  });

  it("the images' scripts call only the hosts runtime.base lists, and each listed host is called", () => {
    const scripts = [
      ...files("images/bin"),
      ...files("images/lib"),
      "images/entrypoint.sh",
    ];
    assert.ok(scripts.length > 10);
    const called = [
      ...new Set(scripts.flatMap((f) => literalHosts(read(f)))),
    ].sort();
    assert.deepEqual(called, Object.keys(SOURCES.runtime.base).sort());
  });

  it("the gateway's code names only the hosts runtime.gateway, runtime.tools and runtime.pages list, and each listed host is named", () => {
    const code = files("apps/gateway/src")
      .filter((f) => /\.(m?js|ts)$/.test(f))
      .map(read)
      // A line that is only a comment cites a page; it calls nothing.
      .map((t) =>
        t
          .split("\n")
          .filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l))
          .join("\n"),
      );
    // An alert's address comes from a browser, and push/device.ts holds it to this list (`.name`: any host under it).
    const push = /const PUSH_HOSTS = (\[[^\]]+\]);/.exec(
      read("apps/gateway/src/push/device.ts"),
    )!;
    const pushHosts = [...push[1]!.matchAll(/"([^"]+)"/g)].map(([, h]) =>
      h!.replace(/^\./, "*."),
    );
    const called = [
      ...new Set([...code.flatMap(literalHosts), ...pushHosts]),
    ].sort();
    // The services it offers by address (SIGN_IN_SERVERS): the tools server beside it is what reaches them.
    assert.deepEqual(
      called,
      [
        ...Object.keys(SOURCES.runtime.gateway),
        ...Object.keys(SOURCES.runtime.tools),
        ...Object.keys(SOURCES.runtime.pages),
      ].sort(),
    );
  });

  it("reads hosts the way it says (literal names only)", () => {
    assert.deepEqual(
      literalHosts(
        [
          "curl https://github.com/x.keys",
          'printf "https://$host/x"',
          "https://app.<zone>",
          "https://github\\.com/(?<o>",
          "http://localhost:8787",
          "https://board.example.org/x",
          "https://auth/verify",
        ].join("\n"),
      ),
      ["github.com"],
    );
  });
});
