import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

// The landing page: the open-source hq on one page. The repository publishes one snapshot per version, so the
// page talks about versions and what is in the box, never about history; pull requests are off.

import { read, visibleCopy } from "./copy.ts";

const [page, config, html] = await Promise.all(
  ["src/page/hq-repo.tsx", "vite.config.ts", "index.html"].map(read),
);
const setupMd = await readFile(
  new URL("../../../docs/agent-setup.md", import.meta.url),
  "utf8",
);

/** Every file of the page that a visitor or a browser reads: the sources, the document and the public files. */
async function pageFiles() {
  const names = [
    "index.html",
    "src/page/hq-repo.tsx",
    "src/page/repo-map.tsx",
    "src/page/stage.tsx",
    "src/page/wordmark.tsx",
    "src/page/use-repo-stats.ts",
    "src/main.tsx",
    "src/page/hq.css",
    "src/page/base.css",
    "public/_headers",
    "public/icon.svg",
  ];
  return Promise.all(names.map(async (name) => [name, await read(name)]));
}

test("the page is about the repository it is built in, and names no owner of its own", async () => {
  const stats = await read("src/page/use-repo-stats.ts");
  assert.match(
    stats,
    /export const REPO = __REPOSITORY__;/,
    "the repository is injected by the build",
  );
  assert.match(
    stats,
    /https:\/\/api\.github\.com\/repos\/\$\{REPO\}/,
    "the numbers come from GitHub's public API",
  );
  assert.match(
    stats,
    /sessionStorage/,
    "the numbers are cached between visits in one tab",
  );
  // The build reads who the page is about from the repository's own replica.json, never from the page.
  assert.match(config!, /replica\.json/);
  assert.match(config!, /__REPOSITORY__: JSON\.stringify\(repository\)/);
  assert.match(config!, /__OWNER_NAME__: JSON\.stringify\(ownerName\)/);
  const replica = JSON.parse(
    await readFile(new URL("../../../replica.json", import.meta.url), "utf8"),
  );
  const owner = replica.engineRepository.split("/")[0];
  for (const [name, text] of await pageFiles()) {
    assert.ok(
      !text!.toLowerCase().includes(owner.toLowerCase()),
      `${name} names the owner ${owner}: it is data of replica.json`,
    );
    if (replica.ownerName)
      assert.ok(
        !text!.includes(replica.ownerName),
        `${name} names the owner's display name: it is data of replica.json`,
      );
  }
  assert.match(page!, /made by \{OWNER_NAME\}/);
  assert.match(page!, /href=\{OWNER_URL\}/);
  for (const link of [
    "`${REPO_URL}/issues`",
    "`${REPO_URL}/issues/new`",
    "`${REPO_URL}/blob/main/docs/quickstart.md`",
    "`${REPO_URL}/blob/main/docs/agent-setup.md`",
    "`${REPO_URL}/releases`",
  ])
    assert.ok(page!.includes(link), link);
  assert.match(
    page!,
    /status === "unavailable"/,
    "a GitHub refusal shows a plain line, never a broken number",
  );
});

test("the page's own address is the build's, and without one there is no canonical link", async () => {
  assert.match(html!, /<link rel="canonical" href="__SITE_URL__" \/>/);
  assert.match(html!, /<meta property="og:url" content="__SITE_URL__" \/>/);
  assert.doesNotMatch(
    html!,
    /https?:\/\/(?!fonts\.g)/,
    "no address of a site is written into the document",
  );
  assert.match(config!, /process\.env\.STATIC_SITE_BASE_URL/);
  assert.match(config!, /html\.replace\(\/\^\.\*__SITE_URL__\.\*\\n\/gm, ""\)/);
});

test("the copy talks about versions, never history, and invites issues but no pull requests", async () => {
  const copy = await visibleCopy();
  assert.doesNotMatch(
    copy,
    /\bcommits?\b|\bhistory\b|\bchangelog\b|\bcontribut/i,
    "no history talk in the visible copy",
  );
  assert.doesNotMatch(
    copy,
    /send (?:us )?a pull request|open a pull request|PRs? welcome/i,
    "pull requests are off",
  );
  assert.match(copy, /Pull requests are off/);
  assert.match(copy, /Open an issue/);
  assert.doesNotMatch(copy, /—|--/);
  assert.doesNotMatch(
    copy,
    /\bexecutor\b/i,
    "the page says what HQ does, not what it is built from (the README credits that)",
  );
  assert.doesNotMatch(
    copy,
    /seamless|unlock|empower|ecosystem|at scale|AI-powered|revolution|supercharge|game[- ]?chang|next[- ]gen|cutting[- ]edge|blazing|magic/i,
  );
  assert.doesNotMatch(
    copy,
    /\b(?:based|deployed) mode\b/i,
    "the page names no mode",
  );
  // The page speaks about hq and to the reader. Who made it is the one line of data, never a voice.
  // Read from the sources with their comments taken out: a paragraph wraps across lines there.
  for (const file of [
    "index.html",
    "src/page/hq-repo.tsx",
    "src/page/repo-map.tsx",
  ]) {
    const text = (await read(file))
      .replace(/\/\*[\s\S]*?\*\//g, " ")
      .replace(/^\s*\/\/.*$/gm, " ");
    assert.doesNotMatch(
      text,
      /\b(?:we|us|our|ours)\b/i,
      `${file} says no we, us or our`,
    );
  }
});

test("the copy says an HQ is your own copy of the HQ repository, cloned next to your projects", async () => {
  const copy = await visibleCopy();
  // Your HQ is your own copy of the HQ repository, cloned next to your projects; its .hq/ folder holds the files.
  assert.match(
    copy,
    /your own copy of the HQ repository, cloned next to your projects/,
  );
  assert.match(copy, /Its \.hq\/ folder holds your fleet file/);
  assert.doesNotMatch(
    copy,
    /the \.hq\/ folder of a repo|one you already have|new one made for it/i,
    "the HQ is not a folder added to a project",
  );
  assert.doesNotMatch(
    copy,
    /home repo|two shapes/i,
    "one layout, no second shape",
  );
  assert.doesNotMatch(
    copy,
    /\bthe (?:one|only) repo(?:sitory)?\b/i,
    "the HQ is a folder, not one repo",
  );
  assert.doesNotMatch(
    copy,
    /sits next to all your other repos/,
    "next to the others is the default",
  );
  for (const line of copy.split("\n").filter((l) => /next to/.test(l)))
    assert.match(line, /by default/, line);
});

test("the mark and the favicon are one drawing of squares", async () => {
  const { readGrid, iconSvg } = await import("../scripts/icon.ts");
  const { grid, tail } = readGrid();
  assert.equal(grid.length, 5, "HQ in five rows");
  assert.ok(
    grid.every((row) => row.length === 7),
    "and seven columns",
  );
  assert.equal(
    grid[tail.row]![tail.col],
    "█",
    "the lime block is a lit square",
  );
  const lit = grid
    .join("")
    .split("")
    .filter((c) => c === "█").length;
  const icon = await read("public/icon.svg");
  assert.equal(
    icon,
    iconSvg(),
    "public/icon.svg is written from the grid (node scripts/icon.ts)",
  );
  assert.equal(
    [...icon.matchAll(/<rect x=/g)].length,
    lit,
    "one block per lit square",
  );
  assert.match(
    await read("src/page/stage.tsx"),
    /import \{ HQ_GRID, TAIL \} from "\.\/wordmark\.tsx";/,
    "the 3D stage builds the same grid",
  );
});

test("every animation stops for reduced motion and while it is not seen", async () => {
  const map = await read("src/page/repo-map.tsx");
  const stage = await read("src/page/stage.tsx");
  const css = await read("src/page/hq.css");
  for (const [name, source] of [
    ["repo-map.tsx", map],
    ["hq-repo.tsx", page],
    ["stage.tsx", stage],
  ]) {
    assert.match(
      source!,
      /prefers-reduced-motion: reduce/,
      `${name} reads the reduced-motion setting`,
    );
  }
  // The stage is a fixed canvas, always on screen: it stops while the tab is hidden, and for reduced
  // motion it draws one frame and is pinned to the top of the page instead of the screen.
  assert.match(stage, /visibilitychange/);
  assert.match(stage, /document\.hidden \? 0 : requestAnimationFrame/);
  assert.match(stage, /loseContext/, "the GL context is released on unmount");
  assert.match(stage, /data-stage-anchor="hero"/);
  assert.match(stage, /data-stage-anchor="outro"/);
  assert.match(
    page!,
    /data-stage-anchor="hero"/,
    "the hero leaves room for the mark",
  );
  assert.match(
    page!,
    /data-stage-anchor="outro"/,
    "and so does the end of the page",
  );
  assert.match(
    css,
    /@media \(prefers-reduced-motion: reduce\)[\s\S]*\.hq-stage \{\s*position: absolute;/,
  );
  assert.match(
    css,
    /@media \(prefers-reduced-motion: reduce\)[\s\S]*\.hq-reveal[^{]*\{\s*opacity: 1;\s*transform: none;/,
    "nothing waits to be revealed",
  );
  // The page's own parallax and reveals: seen through an observer, still for reduced motion.
  assert.match(page!, /IntersectionObserver/);
  assert.match(page!, /data-depth/);
  assert.match(map, /IntersectionObserver/);
  assert.match(
    map,
    /pauseAnimations\(\)/,
    "the packets stop while the map is off screen",
  );
  assert.match(css, /@media \(prefers-reduced-motion: reduce\)/);
});

test("the page loads nothing its security headers refuse", async () => {
  const headers = await read("public/_headers");
  const csp = headers.match(/Content-Security-Policy: (.*)/)![1];
  assert.match(csp!, /connect-src https:\/\/api\.github\.com;/);
  assert.match(csp!, /script-src 'self';/);
  assert.match(csp!, /frame-ancestors 'none'/);
  assert.doesNotMatch(
    html!,
    /<script>(?!<\/script>)/,
    "no inline script: the policy allows none",
  );
});

test("the skills the page names are the default skills the copy ships", async () => {
  const hq = JSON.parse(
    await readFile(
      new URL(
        "../../../packages/orchestrator/standards/hq/hq.json",
        import.meta.url,
      ),
      "utf8",
    ),
  );
  const listed = page!.match(/const SKILLS = \[([^\]]*)\];/)?.[1];
  assert.ok(listed, "the page holds one list of skills");
  assert.deepEqual(
    [...listed.matchAll(/"([^"]+)"/g)].map((m) => m[1]),
    hq.skills.defaults,
  );
});

test("the claims are the ones the docs make: agent subscriptions are the developer's own, ports are the spec's, setup has five steps on either host", async () => {
  // Paragraphs wrap across lines in the source: read them as the one line a visitor sees.
  const copy = `${await visibleCopy()}\n${page!.replace(/\s+/g, " ")}`;
  // A developer uses their own subscription for each agent; the page promises no model choice.
  assert.match(copy, /uses their own subscription for each one/);
  assert.doesNotMatch(copy, /whatever model|any model/i);
  // Ports: the host spec decides, so the page never says "no open ports" or that a server only answers privately.
  assert.doesNotMatch(
    copy,
    /no open ports|only answers on your private network/i,
  );
  assert.match(copy, /opens only the ports its spec names/);
  // The setup: the sign-in service is added, the missing credentials are listed, the host is created by the person.
  assert.match(
    page!,
    /"hq setup host --profile ssh[^"]* --gateway [^"]*"/,
    "a server starts with the command of step 3",
  );
  assert.match(page!, /"hq setup host --host dev --approve <digest>"/);
  assert.doesNotMatch(
    page!,
    /pnpm hq/,
    "the command is what the installer leaves: hq",
  );
  assert.match(copy, /Five commands to your first pod/);
  // Three hosts, five commands each: a server you own first, one Terraform declares, and this machine.
  const hosts = [
    ...page!.matchAll(
      /id: "([a-z-]+)",\s*label: "([^"]+)",\s*note: "([^"]+)",\s*steps: \[([\s\S]*?)\n {4}\],/g,
    ),
  ];
  assert.deepEqual(
    hosts.map((h) => h[1]),
    ["server", "terraform", "docker"],
    "a server you own is the first tab",
  );
  for (const [, id, , , steps] of hosts)
    assert.equal(
      [...steps!.matchAll(/command:\s*"/g)].length,
      5,
      `${id} has five commands`,
    );
  const [, , , machineNote = "", machineSteps = ""] = hosts[2]!;
  // The Terraform tab is the first tab with the folder in place of the address.
  const [first, terraform] = hosts.map((h) =>
    [...h[4]!.matchAll(/command:\s*"([^"]+)"/g)].map((m) => m[1]),
  );
  assert.deepEqual(
    terraform,
    first!.map((c) =>
      c!.replace("--address 203.0.113.7", "--terraform ../infra"),
    ),
  );
  // The page presents its features without labels; docs/stability.md says how far each part has run.
  assert.doesNotMatch(
    copy,
    /experimental|not (?:been )?tested|not run yet|has not run/i,
  );
  assert.match(
    machineNote,
    /one container of a public repository, with no sign-in/,
    "it says what a container holds",
  );
  // Without --gateway, `host images` builds the base image alone (machineImages; the engine's host-images test
  // derives the count from the spec this tab's first command writes): the tab never says two images.
  const machineComments = [...machineSteps.matchAll(/comment: "([^"]+)"/g)].map(
    (m) => m[1]!,
  );
  assert.doesNotMatch(
    machineSteps,
    /--gateway/,
    "this machine's tab writes a host without the gateway",
  );
  for (const words of [machineNote, ...machineComments])
    assert.doesNotMatch(
      words,
      /\btwo images\b|\bimages\b/,
      `one image, not more: ${words}`,
    );
  // Every command of this machine is the quickstart's, with a login and a repository filled in.
  const quickstart = await readFile(
    new URL("../../../docs/quickstart.md", import.meta.url),
    "utf8",
  );
  const block = quickstart
    .split("### On this machine")[1]
    ?.match(/```sh\n([\s\S]*?)```/)?.[1];
  assert.ok(block, "the quickstart has the commands for this machine");
  const commands = [...machineSteps.matchAll(/command:\s*"([^"]+)"/g)].map(
    (m) =>
      m[1]!
        .replace("--user you", "--user <your login>")
        .replace("../app/", "../<repo>/"),
  );
  assert.deepEqual(
    commands,
    block.trim().split("\n"),
    "the page's commands for this machine are the quickstart's",
  );
  // The team side: boards, an agent's owner answers, a cluster keeps serving.
  assert.match(copy, /Your whole team on one board/);
  assert.match(copy, /only its owner can answer/);
  assert.match(copy, /When one host stops, the others keep serving/);
});

test("the path: four steps in order, each with what it gives, what it needs and one command, under the numbers", () => {
  const path = page!.match(/const PATH = \[\n([\s\S]*?)\n\];/)?.[1];
  assert.ok(path, "the page holds the steps in one list");
  const steps = [
    ...path.matchAll(
      /title:\s*"([^"]+)",\s*get:\s*"([^"]+)",\s*need:\s*"([^"]+)",\s*command:\s*"([^"]+)"/g,
    ),
  ].map((m) => m.slice(1));
  assert.deepEqual(
    steps.map((s) => [s[0], s[3]]),
    [
      ["One repository", "hq setup repo"],
      ["Several repositories", "hq setup fleet"],
      ["Your own server", "hq setup host"],
      ["Your team", "hq team add"],
    ],
  );
  assert.ok(
    page!.indexOf('id="path"') > page!.indexOf('className="hq-band"') &&
      page!.indexOf('id="path"') < page!.indexOf('id="inside"'),
  );
  // One way in: every "Get started" leads to the installer and the four steps, and nothing offers a clone beside it.
  assert.match(page!, /<a href="#path">Get started<\/a>/);
  assert.match(page!, /hq-button-ghost" href="#path"/);
  assert.doesNotMatch(page!, /git clone|Clone it/);
  assert.equal(
    [...page!.matchAll(/<InstallLine \/>/g)].length,
    1,
    "the install command is shown once",
  );
  assert.match(page!, /<a href="#install">/, "and the steps link to it");
  assert.match(
    page!,
    /curl -fsSL \$\{new URL\("\/install\.sh", __SITE_ORIGIN__ \|\| window\.location\.href\)\.href\} \| sh/,
    "the installer is this site's own",
  );
  assert.match(page!, /Start alone, with one repository\./);
  // The sections are numbered in order.
  assert.deepEqual(
    [...page!.matchAll(/<Heading\s+n="(\d+)"/g)].map((m) => Number(m[1])),
    [1, 2, 3, 4, 5, 6, 7, 8],
  );
});

test("connectors have no section here: example.com presents them, and this page says only where they run", async () => {
  // docs/site-standard.md: the two sites do not repeat each other, and no section of this page repeats another.
  assert.doesNotMatch(
    page!,
    /kicker="(?:connectors|automations|apps|self-hosted)"/,
  );
  assert.match(
    page!,
    /Connectors and their automations are\{" "\}\s*<a href=\{HOST_IT_URL\}[^>]*>\s*a few more lines in the host's file\s*<\/a>/,
  );
  assert.match(
    page!,
    /What agents sign in to is sealed on your server, never inside a pod\./,
  );
  assert.match(
    html!.match(/<meta name="description" content="([^"]+)"/)![1]!,
    /connectors, automations/,
  );
  assert.doesNotMatch(
    await visibleCopy(),
    /\b(?:Slack|Notion|Linear|team apps?)\b/i,
    "the list of tools is example.com's",
  );
});

test("telling your agent to set it up is a feature of HQ, named on this page", async () => {
  assert.match(page!, /Set it up with your agent/);
  assert.match(page!, /href=\{AGENT_SETUP_URL\}/);
  assert.match(
    page!,
    /Set up HQ for my projects\. Fetch \$\{new URL\("\/setup\.md", __SITE_ORIGIN__ \|\| window\.location\.href\)\.href\} and follow it step by step/,
    "the page shows the prompt, naming its own runbook",
  );
  assert.match(
    config!,
    /__SITE_ORIGIN__: JSON\.stringify\(siteUrl\)/,
    "the prompt's address is the build's, not the address the page was opened on",
  );
  assert.match(
    page!,
    /Show me each command that creates, deletes or stores anything, and wait for my yes before you run it\. Never ask me to paste a secret into this chat\./,
    "the user keeps the approval gates, and no secret is pasted into the chat",
  );
  assert.doesNotMatch(
    page!,
    /Ask me only for the decisions/,
    "the fetched file does not define the approval gates",
  );
  assert.match(
    setupMd,
    /wait for my yes before you run\s+it\. Never ask me to paste a secret/,
    "the runbook carries the same prompt",
  );
  assert.match(
    config!,
    /fileName: "setup\.md"/,
    "the build serves the runbook as /setup.md",
  );
  assert.match(
    config!,
    /docs", "agent-setup\.md"/,
    "from the repository's own docs/agent-setup.md",
  );
});

test("the head is built for search: HQ in capitals, one description, a preview card, the address only from the build", async () => {
  const title = html!.match(/<title>([^<]+)<\/title>/)![1];
  assert.match(title!, /^HQ \| /, "the title starts with HQ in capitals");
  assert.ok(
    title!.length <= 60,
    `the title is ${title!.length} characters, 60 at most`,
  );
  // One line says what HQ is: on the page, without JavaScript and in the preview card's text.
  assert.match(page!, /<h1>Your agents' headquarters\.<\/h1>/);
  assert.match(html!, /<h1>HQ: your agents' headquarters<\/h1>/);
  assert.match(html!, /og:image:alt" content="HQ: your agents' headquarters/);
  assert.match(
    html!,
    /Your agents, your team, your servers\. Open source, Apache-2\.0\./,
  );
  const description = html!.match(
    /<meta name="description" content="([^"]+)"/,
  )![1];
  assert.ok(
    description!.length >= 110 && description!.length <= 165,
    `the description is ${description!.length} characters`,
  );
  assert.match(description!, /^HQ /);
  for (const needle of [
    /<meta name="robots" content="index, follow/,
    /<meta property="og:site_name" content="HQ" \/>/,
    /<meta property="og:title" content="HQ \| /,
    /<meta property="og:image" content="__SITE_URL__og\.png" \/>/,
    /<meta name="twitter:card" content="summary_large_image" \/>/,
    /<meta name="twitter:image" content="__SITE_URL__og\.png" \/>/,
    /<noscript>[\s\S]*<h1>HQ: /,
  ])
    assert.match(html!, needle, String(needle));
  // HQ is written in capitals wherever the head or the footer names the project; `hq` stays for the command and the folder.
  assert.match(page!, /> HQ is Apache-2\.0, made by/);
  assert.doesNotMatch(
    html!.replace(/<code>[^<]*<\/code>/g, ""),
    /\bhq\b(?! *[|/])(?![-.])/,
    "no lowercase hq in the head's words",
  );
  assert.ok(
    (await readFile(new URL("../public/og.png", import.meta.url)))
      .subarray(1, 4)
      .toString() === "PNG",
    "the preview card is a PNG",
  );
  assert.match(config!, /application\/ld\+json/);
  assert.match(config!, /fileName: "robots\.txt"/);
  assert.match(config!, /Disallow: \/app\//);
  assert.match(config!, /fileName: "sitemap\.xml"/);
  assert.match(
    config!,
    /if \(!siteUrl\) return/,
    "a build without an address writes no address",
  );
});

test("an unknown address is a real 404, not the landing page", async () => {
  // Cloudflare Pages serves a project with no top-level 404.html as a single-page app: every unknown path, a
  // missing /assets/ file included, would answer the landing page with 200 and the year-long asset cache.
  const notFound = await readFile(
    new URL("../public/404.html", import.meta.url),
    "utf8",
  );
  assert.match(notFound, /name="robots" content="noindex"/);
  assert.doesNotMatch(notFound, /<script/i, "the 404 page runs nothing");
  assert.match(notFound, /href="\/"/);
});

test("the landing's headers deny the powerful features it never uses", async () => {
  const headers = await readFile(
    new URL("../public/_headers", import.meta.url),
    "utf8",
  );
  const generic = headers.slice(0, headers.indexOf("\n/setup.md"));
  const policy = generic.match(/Permissions-Policy: ([^\n]*)/)?.[1] ?? "";
  for (const feature of [
    "camera",
    "microphone",
    "geolocation",
    "payment",
    "usb",
  ])
    assert.ok(policy.includes(`${feature}=()`), feature);
  assert.match(generic, /Cross-Origin-Opener-Policy: same-origin/);
});
