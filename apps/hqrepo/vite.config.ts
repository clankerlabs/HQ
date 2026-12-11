// apps/hqrepo/vite.config.ts -- the landing page builds to dist/: one page (index.html) and hashed
// files under /assets/. WHO the page is about is data of the repository that builds it, never a literal of
// the page: the repository and its owner's display name come from ../../replica.json (the one file a copy
// edits), and the page's own address from STATIC_SITE_BASE_URL, which the release pipeline sets from the
// site this repository declares (docs/replicator.md). Without an address the page carries no canonical link.
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";

const here = path.dirname(fileURLToPath(import.meta.url));
const replica = JSON.parse(readFileSync(path.join(here, "..", "..", "replica.json"), "utf8")) as {
  engineRepository: string;
  ownerName?: string;
};
// The repository the page is about: this repository's own (replica.json), unless the build is told another
// one. A site that is built in one repository and describes another (the source of a copy, for the one
// release that publishes it) names the other in HQREPO_REPOSITORY.
const repository = process.env.HQREPO_REPOSITORY || replica.engineRepository;
if (!/^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9_.-]{1,100}$/.test(repository)) throw new Error(`the repository must be owner/name: ${repository}`);
const owner = repository.split("/")[0]!;
const ownerName = process.env.HQREPO_OWNER_NAME || replica.ownerName || owner;
const siteUrl = process.env.STATIC_SITE_BASE_URL ? `${new URL(process.env.STATIC_SITE_BASE_URL).origin}/` : "";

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
      const raw = readFileSync(path.join(here, "..", "..", "docs", "agent-setup.md"), "utf8");
      const body = raw
        .replace(/^---\n[\s\S]*?\n---\n+/, "")
        .replace(/\]\(([a-z0-9-]+)\.md(#[^)]*)?\)/g, (_m, slug: string, hash?: string) => `](${blob}/${slug}.md${hash ?? ""})`);
      this.emitFile({ type: "asset", fileName: "setup.md", source: body });
    },
  };
}

/** The page's own address, where the release knows it: the canonical link and the preview card. */
function siteAddress(): Plugin {
  return {
    name: "site-address",
    transformIndexHtml: html => (siteUrl ? html.replaceAll("__SITE_URL__", siteUrl) : html.replace(/^.*__SITE_URL__.*\n/gm, "")),
  };
}

/**
 * What a search engine reads beyond the words: the structured description of the project (JSON-LD, a data block the
 * page's CSP does not run), a robots file and a sitemap. All three need the page's own address, so without one
 * (a local build) none is written; the repository and its owner come from the same data as the page.
 */
function searchEngines(): Plugin {
  const repoUrl = `https://github.com/${repository}`;
  return {
    name: "search-engines",
    transformIndexHtml: html => {
      if (!siteUrl) return html;
      const data = {
        "@context": "https://schema.org",
        "@type": "SoftwareSourceCode",
        name: "HQ",
        description: "An open-source repository that sets up Claude Code, Codex and the Antigravity CLI for a team and runs every developer's environment on servers they own.",
        url: siteUrl,
        codeRepository: repoUrl,
        license: "https://www.apache.org/licenses/LICENSE-2.0",
        programmingLanguage: "TypeScript",
        author: { "@type": "Organization", name: ownerName, url: `https://github.com/${owner}` },
      };
      const json = JSON.stringify(data).replaceAll("<", "\\u003c");
      return html.replace("</head>", `    <script type="application/ld+json">${json}</script>\n  </head>`);
    },
    generateBundle() {
      if (!siteUrl) return;
      this.emitFile({ type: "asset", fileName: "robots.txt", source: `User-agent: *\nAllow: /\nDisallow: /app/\nDisallow: /seal/\n\nSitemap: ${siteUrl}sitemap.xml\n` });
      this.emitFile({ type: "asset", fileName: "sitemap.xml", source: `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n  <url><loc>${siteUrl}</loc></url>\n</urlset>\n` });
    },
  };
}

export default defineConfig({
  plugins: [react(), siteAddress(), searchEngines(), agentSetup()],
  define: { __REPOSITORY__: JSON.stringify(repository), __OWNER_NAME__: JSON.stringify(ownerName) },
  build: { outDir: "dist", assetsDir: "assets", sourcemap: false },
});
