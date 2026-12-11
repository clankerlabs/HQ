#!/usr/bin/env node
// The check a published deployment of the landing page must pass: it serves this page's own shell, not a
// stale or a foreign one. Run against the deployment's address by the release (the static contract's
// `smokeCommand`).
//
//   node apps/hqrepo/scripts/smoke.mjs <https url>
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * The page a published deployment must serve: hq's own shell, not a stale or foreign one.
 *
 * A deployment's own address is not served for a few seconds after the upload says it is complete (the edge
 * answers 522 until then), so a miss is tried again, `attempts` times in all, `waitMs` apart. A page that is
 * really wrong fails after the last attempt with the last answer.
 */
export async function smokeUrl(url, { fetchImpl = fetch, attempts = 10, waitMs = 6000 } = {}) {
  let failure;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      const response = await fetchImpl(url, { redirect: "follow", signal: AbortSignal.timeout(30000) });
      const body = await response.text();
      if (!response.ok) throw new Error(`${url} answered HTTP ${response.status}`);
      if (!body.includes('<div id="root"></div>') || !body.includes("<title>HQ |")) throw new Error(`${url} does not serve the landing page`);
      return;
    } catch (error) {
      failure = error;
      if (attempt < attempts) await new Promise(resolve => setTimeout(resolve, waitMs));
    }
  }
  throw failure;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const url = process.argv[2];
  if (!url || !/^https:\/\//.test(url)) {
    console.error("usage: node apps/hqrepo/scripts/smoke.mjs <https url>");
    process.exit(2);
  }
  smokeUrl(url).then(
    () => console.log(`smoke: ${url} serves the landing page`),
    error => {
      console.error(`::error::${error.message}`);
      process.exit(1);
    },
  );
}
