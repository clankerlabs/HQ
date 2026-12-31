#!/usr/bin/env node
// The checks a published hqrepo.com must pass.
//
//   smokeUrl      one address serves this page's own shell (and, with `expect`, the release it was built for).
//   readRelease   one address serves /release.json, and the files it names have exactly the sha256 it states: the
//                 runbook an agent fetches (/setup.md), the installer (/install.sh), the page that seals secrets
//                 (/seal/) and the page that registers an App (/app/). A title match proves nothing about those bytes.
//   smokeRelease  the immutable deployment and the production domain serve THE SAME release, byte for byte.
//                 A domain that serves anything else (a stale deployment, another project, a changed edge rule)
//                 FAILS the publish: it is not a warning, because the domain is what people and agents use.
//
// The release is the build's own stamp (apps/hqrepo/vite.config.ts writes /release.json: the tag, the commit of
// the public copy at the tag, and the sha256 of those files).
//
//   node apps/hqrepo/scripts/smoke.ts <https url> [--domain <https url>] [--tag <vX.Y.Z>] [--commit <sha>]
import { createHash } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** The files /release.json names, in this order. vite.config.ts writes the same ones. */
export const RELEASE_FILES = [
  "setup.md",
  "install.sh",
  "seal/index.html",
  "app/index.html",
];

const TAG = /^v\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/;
const COMMIT = /^[0-9a-f]{40}$/;
const SHA256 = /^[0-9a-f]{64}$/;

/** What a publish knows it published; either may be left out. */
type Expected = { tag?: string; commit?: string };
/** How an address is asked: the fetch, how many times and how far apart, and the release it must serve. */
type Asking = {
  fetchImpl?: typeof fetch;
  attempts?: number;
  waitMs?: number;
  expect?: Expected;
};

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** `fn` again after `waitMs`, `attempts` times in all; the last failure is the one thrown. */
async function retrying<T>(
  fn: () => Promise<T>,
  { attempts, waitMs }: { attempts: number; waitMs: number },
): Promise<T> {
  let failure;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return await fn();
    } catch (error) {
      failure = error;
      if (attempt < attempts) await wait(waitMs);
    }
  }
  throw failure;
}

const origin = (url: string) => url.replace(/\/+$/, "");

async function fetchOk(url: string, fetchImpl: typeof fetch) {
  const response = await fetchImpl(url, {
    redirect: "follow",
    signal: AbortSignal.timeout(30000),
  });
  if (!response.ok) throw new Error(`${url} answered HTTP ${response.status}`);
  return response;
}

/**
 * The release one address serves: its /release.json, valid in shape, with every named file hashed and equal to
 * what the stamp states. `expect` ({ tag, commit }, either optional) is what the publisher knows it published.
 */
export async function readRelease(
  base: string,
  { fetchImpl = fetch, expect = {} }: Asking = {},
) {
  const root = origin(base);
  let stamp;
  try {
    stamp = JSON.parse(
      await (await fetchOk(`${root}/release.json`, fetchImpl)).text(),
    );
  } catch (error) {
    if (error instanceof SyntaxError)
      throw new Error(`${root}/release.json is not JSON`);
    throw error;
  }
  const names = Object.keys(stamp?.sha256 ?? {});
  const shaped =
    TAG.test(stamp?.tag ?? "") &&
    COMMIT.test(stamp?.commit ?? "") &&
    names.length === RELEASE_FILES.length &&
    RELEASE_FILES.every((file) => SHA256.test(stamp.sha256[file] ?? ""));
  if (!shaped)
    throw new Error(
      `${root}/release.json is not a release stamp (a tag, a commit and the sha256 of ${RELEASE_FILES.join(", ")})`,
    );
  if (expect.tag && stamp.tag !== expect.tag)
    throw new Error(`${root} serves release ${stamp.tag}, not ${expect.tag}`);
  if (expect.commit && stamp.commit !== expect.commit)
    throw new Error(
      `${root} serves the copy at ${stamp.commit}, not ${expect.commit}`,
    );
  for (const file of RELEASE_FILES) {
    const bytes = Buffer.from(
      await (await fetchOk(`${root}/${file}`, fetchImpl)).arrayBuffer(),
    );
    const actual = createHash("sha256").update(bytes).digest("hex");
    if (actual !== stamp.sha256[file])
      throw new Error(
        `${root}/${file} is not the built file: sha256 ${actual}, the release stamp says ${stamp.sha256[file]}`,
      );
  }
  return {
    tag: stamp.tag,
    commit: stamp.commit,
    sha256: Object.fromEntries(
      RELEASE_FILES.map((file) => [file, stamp.sha256[file]]),
    ),
  };
}

/**
 * A deployment's own address is not served for a few seconds after the upload says it is complete (the edge
 * answers 522 until then), so a miss is tried again, `attempts` times in all, `waitMs` apart. A page that is
 * really wrong fails after the last attempt with the last answer. With `expect`, the address must also serve
 * that release (readRelease).
 */
export async function smokeUrl(
  url: string,
  { fetchImpl = fetch, attempts = 10, waitMs = 6000, expect }: Asking = {},
) {
  await retrying(
    async () => {
      const body = await (await fetchOk(url, fetchImpl)).text();
      if (
        !body.includes('<div id="root"></div>') ||
        !body.includes("<title>HQ |")
      )
        throw new Error(`${url} does not serve the landing page`);
      if (expect) await readRelease(url, { fetchImpl, expect });
    },
    { attempts, waitMs },
  );
}

/**
 * The immutable deployment and the production domain serve the same release. The deployment is read first, and
 * must be exactly what was built; the domain is then read for as long as the edge takes to move it. A domain
 * that never serves that release throws, with what it served instead.
 */
export async function smokeRelease({
  deployment,
  domain,
  expect,
  fetchImpl = fetch,
  attempts = 10,
  waitMs = 6000,
}: Asking & { deployment: string; domain: string }) {
  const built = await retrying(
    () => readRelease(deployment, { fetchImpl, expect }),
    { attempts, waitMs },
  );
  await retrying(
    async () => {
      const live = await readRelease(domain, { fetchImpl, expect });
      if (JSON.stringify(live) !== JSON.stringify(built)) {
        throw new Error(
          `${domain} serves release ${live.tag} (${live.commit}), not the deployment's ${built.tag} (${built.commit}) or its files differ`,
        );
      }
    },
    { attempts, waitMs },
  );
  return built;
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const args = process.argv.slice(2);
  const option = (name: string) =>
    args.includes(name) ? args[args.indexOf(name) + 1] : undefined;
  const url = args[0];
  const domain = option("--domain");
  const expect = { tag: option("--tag"), commit: option("--commit") };
  if (
    !url ||
    !/^https:\/\//.test(url) ||
    (domain && !/^https:\/\//.test(domain))
  ) {
    console.error(
      "usage: node apps/hqrepo/scripts/smoke.ts <https url> [--domain <https url>] [--tag <vX.Y.Z>] [--commit <sha>]",
    );
    process.exit(2);
  }
  const done = domain
    ? smokeRelease({ deployment: url, domain, expect })
    : smokeUrl(url, {
        expect: expect.tag || expect.commit ? expect : undefined,
      });
  done.then(
    () =>
      console.log(
        `smoke: ${url}${domain ? ` and ${domain}` : ""} serve the landing page${domain ? " and the same release" : ""}`,
      ),
    (error) => {
      console.error(`::error::${error.message}`);
      process.exit(1);
    },
  );
}
