// What the release check (src/release-check) reads, made up: two projects at GitHub, the releases and published
// security problems of what they are built on, and npm's registry. `fetch` answers it in a test; the same function
// behind an http server answers the app running at a real tools server.

const NOW = Date.parse("2026-12-29T12:00:00Z");
export const now = NOW;
const day = (n: number) => new Date(NOW - n * 24 * 60 * 60_000).toISOString();
const release = (
  repo: string,
  tag: string,
  days: number,
  body: string,
  more = {},
) => ({
  tag_name: tag,
  name: tag,
  body,
  html_url: `https://github.com/${repo}/releases/tag/${tag}`,
  published_at: day(days),
  draft: false,
  prerelease: false,
  ...more,
});

const LOCK = `lockfileVersion: '9.0'

importers:

  .:
    dependencies:
      '@acme/kit':
        specifier: ^2.0.0
        version: 2.1.0(react@19.0.0)
      react:
        specifier: ^19.0.0
        version: 19.0.0
      react-dom:
        specifier: ^19.0.0
        version: 19.0.0(react@19.0.0)

  apps/api:
    dependencies:
      parser:
        specifier: ^1.0.0
        version: 1.4.0

packages:

  parser@1.4.0:
    resolution: {integrity: sha512-x}
`;

export const FILES: Record<string, Record<string, string>> = {
  "acme/shop": {
    "package.json": JSON.stringify({
      dependencies: {
        "@acme/kit": "^2.0.0",
        react: "^19.0.0",
        "react-dom": "^19.0.0",
        mine: "workspace:*",
      },
      devDependencies: { vite: "^5.0.0" },
    }),
    "pnpm-lock.yaml": LOCK,
    "apps/api/package.json": JSON.stringify({
      dependencies: { parser: "^1.0.0" },
    }),
    "apps/api/test/fixtures/package.json": JSON.stringify({
      dependencies: { "left-pad": "1.0.0" },
    }),
    "docker-compose.yml":
      "services:\n  proxy:\n    image: traefik:v3.3.7\n  db:\n    image: postgres:17.2-alpine\n  app:\n    image: ${IMAGE}\n",
  },
  "acme/site": {
    "package.json": JSON.stringify({ dependencies: { react: "19.1.0" } }),
    Dockerfile: "FROM node:22 AS build\nFROM caddy:2.10.2\n",
  },
};

export const RELEASES: Record<string, unknown> = {
  "traefik/traefik": [
    release("traefik/traefik", "v3.9.0-rc1", 1, "- [k8s] A preview", {
      prerelease: true,
    }),
    release(
      "traefik/traefik",
      "v3.8.3",
      5,
      "**Bug fixes:**\n- **[http]** Fix a header ([#12000](https://github.com/traefik/traefik/pull/12000) by [@ada](https://github.com/ada))",
    ),
    release(
      "traefik/traefik",
      "v3.8.0",
      40,
      "**Enhancements:**\n- **[docker]** Add health checks to the Docker provider ([#11900](https://github.com/traefik/traefik/pull/11900) by [@ada](https://github.com/ada))\n- **[k8s]** Support Gateway API v1.7\n\n**Documentation:**\n- Mention @everyone in the guide",
    ),
    release("traefik/traefik", "v3.3.7", 300, "**Bug fixes:**\n- Old"),
  ],
  "caddyserver/caddy": [
    release(
      "caddyserver/caddy",
      "v2.10.3",
      20,
      "## What's Changed\n* Fix a typo",
    ),
    release("caddyserver/caddy", "v2.10.2", 90, ""),
  ],
  "facebook/react": [
    release(
      "facebook/react",
      "v19.2.0",
      1,
      "## New React Features\n- Too fresh",
    ),
    release(
      "facebook/react",
      "v19.1.0",
      60,
      "## New Features\n\n* `<Activity>`: a new way to hide and restore the UI and internal state of its children by @grace in https://github.com/facebook/react/pull/1\n* Bump rollup from 1 to 2\n\n## Internal\n* Nothing for anyone",
    ),
    release("facebook/react", "v19.0.0", 200, ""),
  ],
  "acme/kit": [
    release("acme/kit", "@acme/other@3.0.0", 10, "- Not this one"),
    release(
      "acme/kit",
      "@acme/kit@2.2.0",
      10,
      "### Minor Changes\n\n- 1a2b3c4: Add themes that follow the system",
    ),
    release("acme/kit", "@acme/kit@2.1.0", 50, ""),
  ],
  "acme/parser": [
    release("acme/parser", "v1.4.2", 1, "- Stop reading past the end"),
  ],
};

const ADVISORIES: Record<string, unknown> = {
  "traefik/traefik": [
    {
      ghsa_id: "GHSA-aaaa-aaaa-aaaa",
      severity: "critical",
      summary: "Requests can skip the sign-in",
      vulnerabilities: [
        {
          package: { ecosystem: "go", name: "github.com/traefik/traefik/v3" },
          vulnerable_version_range: ">= 3.0.0, < 3.6.1",
          patched_versions: "3.6.1",
        },
      ],
    },
    {
      ghsa_id: "GHSA-bbbb-bbbb-bbbb",
      severity: "low",
      summary: "A small one",
      vulnerabilities: [
        {
          package: { ecosystem: "go", name: "t" },
          vulnerable_version_range: "<= 3.8.2",
          patched_versions: "3.8.3",
        },
      ],
    },
  ],
};
const PACKAGES = [
  {
    ghsa_id: "GHSA-cccc-cccc-cccc",
    severity: "high",
    summary: "Reads past the end of a file",
    vulnerabilities: [
      {
        package: { ecosystem: "npm", name: "parser" },
        vulnerable_version_range: ">= 1.0.0, < 1.4.2",
        first_patched_version: "1.4.2",
      },
    ],
  },
];
const NPM: Record<string, unknown> = {
  react: {
    version: "19.2.0",
    repository: { url: "git+https://github.com/facebook/react.git" },
  },
  "react-dom": {
    version: "19.2.0",
    repository: {
      url: "git+https://github.com/facebook/react.git",
      directory: "packages/react-dom",
    },
  },
  "@acme/kit": { version: "2.2.0", repository: "github:acme/kit" },
  parser: { version: "1.4.2", repository: "acme/parser" },
};

const answer = (body: unknown, status = 200) =>
  new Response(typeof body === "string" ? body : JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

/** Answers a request to GitHub or to npm's registry, by its path alone; `asked` collects them. */
export function publicWorld(asked: string[] = []) {
  return (url: string) => {
    const u = new URL(url);
    const path = decodeURIComponent(u.pathname);
    asked.push(path + u.search);
    let m = /^\/repos\/([^/]+\/[^/]+)\/(.+)$/.exec(path);
    if (m) {
      const [, repo = "", rest = ""] = m;
      const files = FILES[repo];
      if (rest === "git/trees/HEAD")
        return files
          ? answer({
              tree: Object.entries(files).map(([p, text]) => ({
                path: p,
                type: "blob",
                size: text.length,
              })),
            })
          : answer({}, 404);
      if (rest.startsWith("contents/"))
        return files?.[rest.slice(9)]
          ? answer(files[rest.slice(9)])
          : answer({}, 404);
      if (rest === "releases")
        return RELEASES[repo] ? answer(RELEASES[repo]) : answer({}, 404);
      if (rest === "security-advisories") return answer(ADVISORIES[repo] ?? []);
    }
    if (path === "/advisories") return answer(PACKAGES);
    m = /^\/(.+)\/latest$/.exec(path);
    return m && NPM[m[1]!] ? answer(NPM[m[1]!]) : answer({}, 404);
  };
}
