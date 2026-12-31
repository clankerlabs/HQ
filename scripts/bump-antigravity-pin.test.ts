// scripts/bump-antigravity-pin.ts: the one way the Antigravity CLI pin moves. Everything it does
// with the network is handed in, so this runs with none (`node --test`; tests/antigravity-pin.test.ts
// runs it with the rest of the repository's suites).
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  MANIFEST_BASE,
  bump,
  pinFromManifests,
  pinOf,
  render,
} from "./bump-antigravity-pin.ts";

const pinText = readFileSync(
  new URL("../images/features/src/antigravity/sources.json", import.meta.url),
  "utf8",
);
const sources = JSON.parse(pinText);
const pin = pinOf(sources);
const sha = (c: string) => c.repeat(128);
const manifest = (version: string, c: string, dir: string, file: string) => ({
  version,
  url: `https://storage.googleapis.com/antigravity-public/antigravity-cli/${version}-1/${dir}/${file}`,
  sha512: sha(c),
});
const manifests = (version: string) => ({
  amd64: manifest(version, "a", "linux-x64", "cli_linux_x64.tar.gz"),
  arm64: manifest(version, "b", "linux-arm", "cli_linux_arm64.tar.gz"),
});
const serve = (m: ReturnType<typeof manifests>) => async (url: string) => {
  if (url === `${MANIFEST_BASE}/linux_amd64.json`) return m.amd64;
  if (url === `${MANIFEST_BASE}/linux_arm64.json`) return m.arm64;
  throw new Error(`unexpected request ${url}`);
};

test("the pin file is exactly what the script writes (stable key order, one final newline)", () => {
  assert.equal(render(sources), pinText);
});

test("a write changes the Antigravity entry and nothing else of the pin file", async () => {
  const writes: string[] = [];
  await bump({
    readPin: () => pinText,
    writePin: (t) => writes.push(t),
    fetchJson: serve(manifests("9.9.9")),
    write: true,
  });
  const after = JSON.parse(writes[0]!);
  assert.equal(pinOf(after).version, "9.9.9");
  const { antigravity: _was, ...otherFiles } = sources.files;
  const { antigravity: _is, ...otherAfter } = after.files;
  assert.deepEqual(otherAfter, otherFiles);
  assert.deepEqual({ ...after, files: null }, { ...sources, files: null });
});

test("a new version is shown and nothing is written without --write", async () => {
  const writes: string[] = [];
  const r = await bump({
    readPin: () => pinText,
    writePin: (t) => writes.push(t),
    fetchJson: serve(manifests("9.9.9")),
  });
  assert.equal(r.changed, true);
  assert.equal(r.lines[0], `version: ${pin.version} -> 9.9.9`);
  assert.match(r.lines.join("\n"), /amd64 sha512/);
  assert.match(r.lines.join("\n"), /arm64 url/);
  assert.deepEqual(writes, []);
  assert.equal(pinOf(JSON.parse(r.text)).version, "9.9.9");
});

test("--write writes the new pin, and a second run writes nothing", async () => {
  const writes: string[] = [];
  const moved = await bump({
    readPin: () => pinText,
    writePin: (t) => writes.push(t),
    fetchJson: serve(manifests("9.9.9")),
    write: true,
  });
  assert.equal(moved.changed, true);
  assert.equal(writes.length, 1);
  assert.equal(pinOf(JSON.parse(writes[0]!)).amd64.sha512, sha("a"));
  const same = await bump({
    readPin: () => writes[0]!,
    writePin: (t) => writes.push(t),
    fetchJson: serve(manifests("9.9.9")),
    write: true,
  });
  assert.deepEqual(
    { changed: same.changed, lines: same.lines },
    { changed: false, lines: [] },
  );
  assert.equal(writes.length, 1);
});

test("manifests that name two versions, a download outside Google's bucket or no checksum are refused", () => {
  const m = manifests("9.9.9");
  assert.throws(
    () => pinFromManifests({ ...m, arm64: manifests("9.9.8").arm64 }),
    /two versions/,
  );
  assert.throws(
    () =>
      pinFromManifests({
        ...m,
        amd64: { ...m.amd64, url: "https://example.com/a.tar.gz" },
      }),
    /outside Google's release bucket/,
  );
  assert.throws(
    () => pinFromManifests({ ...m, amd64: { ...m.amd64, sha512: "abc" } }),
    /no SHA-512/,
  );
  assert.throws(
    () => pinFromManifests({ ...m, amd64: { ...m.amd64, version: "latest" } }),
    /no exact version/,
  );
});

test("--verify downloads each file and refuses a checksum that is not the manifest's, writing nothing", async () => {
  const writes: string[] = [];
  const m = manifests("9.9.9");
  await assert.rejects(
    bump({
      readPin: () => pinText,
      writePin: (t) => writes.push(t),
      fetchJson: serve(m),
      download: async (url) =>
        url === m.amd64.url ? m.amd64.sha512 : sha("c"),
      write: true,
      verify: true,
    }),
    /arm64: the download's SHA-512/,
  );
  assert.equal(writes.length, 0);
  const ok = await bump({
    readPin: () => pinText,
    writePin: (t) => writes.push(t),
    fetchJson: serve(m),
    download: async (url) =>
      url === m.amd64.url ? m.amd64.sha512 : m.arm64.sha512,
    write: true,
    verify: true,
  });
  assert.equal(ok.changed, true);
  assert.equal(writes.length, 1);
});
