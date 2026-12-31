// apps/hqrepo/vite.config.ts -- the landing page builds to dist/: one page (index.html) and hashed
// files under /assets/. WHO the page is about is data of the repository that builds it, never a literal of
// the page: the repository and its owner's display name come from ../../replica.json (the one file a copy
// edits), and the page's own address from STATIC_SITE_BASE_URL, which the release pipeline sets from the
// site this repository declares (docs/replicator.md). Without an address the page carries no canonical link.
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";

const replica = JSON.parse(
  readFileSync(
    path.join(import.meta.dirname, "..", "..", "replica.json"),
    "utf8",
  ),
) as {
  engineRepository: string;
  ownerName?: string;
};
// The repository the page is about: this repository's own (replica.json), unless the build is told another
// one. A site that is built in one repository and describes another (the source of a copy, for the one
// release that publishes it) names the other in HQREPO_REPOSITORY.
const repository = process.env.HQREPO_REPOSITORY || replica.engineRepository;
if (!/^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9_.-]{1,100}$/.test(repository))
  throw new Error(`the repository must be owner/name: ${repository}`);
const owner = repository.split("/")[0]!;
const ownerName = process.env.HQREPO_OWNER_NAME || replica.ownerName || owner;
const siteUrl = process.env.STATIC_SITE_BASE_URL
  ? `${new URL(process.env.STATIC_SITE_BASE_URL).origin}/`
  : "";

/**
 * The runbook an agent fetches (`/setup.md`): the repository's own docs/agent-setup.md, as plain Markdown. One
 * source, so the prompt on the page, the README and the runbook cannot drift. Front matter is dropped and the page's
 * relative links are made absolute against the repository, because a fetched file has no repository around it.
 */
function agentSetup(): Plugin {
  const blob = `https://github.com/${repository}/blob/main/docs`;
  return {
    name: "agent-setup",
    generateBundle() {
      const raw = readFileSync(
        path.join(import.meta.dirname, "..", "..", "docs", "agent-setup.md"),
        "utf8",
      );
      const body = raw
        .replace(/^---\n[\s\S]*?\n---\n+/, "")
        .replace(
          /\]\(([a-z0-9-]+)\.md(#[^)]*)?\)/g,
          (_m, slug: string, hash?: string) =>
            `](${blob}/${slug}.md${hash ?? ""})`,
        );
      this.emitFile({ type: "asset", fileName: "setup.md", source: body });
    },
  };
}

/**
 * The installer (`/install.sh`, `curl … | sh`): install.sh with the repository this site is about and the release it
 * was built for written into it, so what it gets from GitHub is checked against a commit. Without a release (a local
 * build) it looks the newest one up.
 */
function installer(): Plugin {
  const values = {
    REPOSITORY: repository,
    RELEASE_TAG: process.env.HQREPO_RELEASE_TAG ?? "",
    RELEASE_COMMIT: process.env.HQREPO_RELEASE_COMMIT ?? "",
  };
  return {
    name: "installer",
    generateBundle() {
      let source = readFileSync(
        path.join(import.meta.dirname, "install.sh"),
        "utf8",
      );
      for (const [name, value] of Object.entries(values)) {
        if (!/^[A-Za-z0-9_./-]*$/.test(value))
          throw new Error(`${name} is not a plain word: ${value}`);
        const line = new RegExp(`^${name}="[^"]*"$`, "m");
        if (!line.test(source))
          throw new Error(`install.sh has no line for ${name}`);
        source = source.replace(line, `${name}="${value}"`);
      }
      this.emitFile({ type: "asset", fileName: "install.sh", source });
    },
  };
}

/**
 * What needs the page's own address: the canonical link and the preview card, and what a search engine reads
 * beyond the words (JSON-LD, a data block the page's CSP does not run; a robots file; a sitemap). Without an
 * address (a local build) the lines that carry one are dropped and none of the rest is written.
 */
function siteAddress(): Plugin {
  return {
    name: "site-address",
    transformIndexHtml: (html) => {
      if (!siteUrl) return html.replace(/^.*__SITE_URL__.*\n/gm, "");
      const data = {
        "@context": "https://schema.org",
        "@type": "SoftwareSourceCode",
        name: "HQ",
        description:
          "An open-source repository that sets up Claude Code, Codex and the Antigravity CLI for one repository or a whole team, and runs every developer's environment on servers they own.",
        url: siteUrl,
        codeRepository: `https://github.com/${repository}`,
        license: "https://www.apache.org/licenses/LICENSE-2.0",
        programmingLanguage: "TypeScript",
        author: {
          "@type": "Organization",
          name: ownerName,
          url: `https://github.com/${owner}`,
        },
      };
      const json = JSON.stringify(data).replaceAll("<", "\\u003c");
      return html
        .replaceAll("__SITE_URL__", siteUrl)
        .replace(
          "</head>",
          `    <script type="application/ld+json">${json}</script>\n  </head>`,
        );
    },
    generateBundle() {
      if (!siteUrl) return;
      this.emitFile({
        type: "asset",
        fileName: "robots.txt",
        source: `User-agent: *\nAllow: /\nDisallow: /app/\nDisallow: /seal/\n\nSitemap: ${siteUrl}sitemap.xml\n`,
      });
      this.emitFile({
        type: "asset",
        fileName: "sitemap.xml",
        source: `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n  <url><loc>${siteUrl}</loc></url>\n</urlset>\n`,
      });
    },
  };
}

/**
 * The files whose bytes decide what a person is asked to trust (the runbook an agent fetches, the installer, the page
 * that seals secrets, the page that registers an App): `/release.json` names the release they belong to and their
 * sha256, so a deployment can be compared with the build, and the live domain with the deployment
 * (scripts/smoke.ts). Written only when the release workflow says which release this build is
 * (HQREPO_RELEASE_TAG, and HQREPO_RELEASE_COMMIT: the commit of the PUBLIC copy at that tag); a local build writes none.
 */
const RELEASE_FILES = [
  "setup.md",
  "install.sh",
  "seal/index.html",
  "app/index.html",
] as const;
function releaseStamp(): Plugin {
  const tag = process.env.HQREPO_RELEASE_TAG ?? "";
  const commit = process.env.HQREPO_RELEASE_COMMIT ?? "";
  let outDir = "";
  return {
    name: "release-stamp",
    apply: "build",
    configResolved(config) {
      outDir = path.resolve(config.root, config.build.outDir);
    },
    // After the bundle AND the public folder are on disk: the page files are copied, not bundled.
    closeBundle() {
      if (!tag && !commit) return;
      if (!/^v\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(tag))
        throw new Error(
          `HQREPO_RELEASE_TAG is not a release tag: ${tag || "(unset)"}`,
        );
      if (!/^[0-9a-f]{40}$/.test(commit))
        throw new Error(
          `HQREPO_RELEASE_COMMIT is not a full commit: ${commit || "(unset)"}`,
        );
      const sha256 = Object.fromEntries(
        RELEASE_FILES.map((file) => [
          file,
          createHash("sha256")
            .update(readFileSync(path.join(outDir, file)))
            .digest("hex"),
        ]),
      );
      writeFileSync(
        path.join(outDir, "release.json"),
        `${JSON.stringify({ tag, commit, sha256 })}\n`,
      );
    },
  };
}

export default defineConfig({
  plugins: [react(), siteAddress(), agentSetup(), installer(), releaseStamp()],
  define: {
    __REPOSITORY__: JSON.stringify(repository),
    __OWNER_NAME__: JSON.stringify(ownerName),
    __SITE_ORIGIN__: JSON.stringify(siteUrl),
  },
});
