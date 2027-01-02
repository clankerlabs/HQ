// apps/client/e2e/screens.ts -- one phone screenshot of every screen and flow
// state, from the REAL app against a REAL gateway (harness.ts), so a change to
// the interface can be looked at beside what it was.
//
//   pnpm run build && pnpm run screens [name]
//
// 390x844 at 2x, touch, as an iPhone in a browser: one PNG per screen into
// `screens/<name>/` of the repository's git-ignored `.local` folder (default `after`;
// `before` is the set kept before a change). The set follows the flows a
// person walks (sign in and the first channel; an agent that asks; signing an
// agent in; changes and "ask about this"; a thread; the + sheet; running a
// workflow; the board menu; connections; reconnecting; the computer; search;
// notifications). A shot that cannot be taken is said and skipped, never fatal,
// so the script also runs against an older build of the app. Chromium:
// harness.ts `launchBrowser`.

import assert from "node:assert/strict";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import path from "node:path";
import { sleep } from "@clankerlabs/common/testing";
import { messageOf } from "@clankerlabs/common/core/values";
import { chromium } from "playwright";
import type { Browser, BrowserContext, Locator, Page } from "playwright";
import { id, until } from "./steps.ts";

import { CLIENT, launchBrowser, startHarness } from "./harness.ts";
import type { Harness } from "./harness.ts";
import {
  ASK,
  HOSTED_ROWS,
  KEYS,
  MADE,
  NAME,
  WAYS,
  connector,
  declared,
  hostedApps,
  pick,
  startFakeIntegration,
} from "./integration.ts";
import { refuse, servers, startIssuer } from "./issuer.ts";
import { auditPhone } from "./phone-audit.ts";

// SCREENS_SIZE=375x667 takes the set on another phone; SCREENS_ONLY=connectors one phase of it (`phases` below).
const [WIDTH, HEIGHT] = (process.env.SCREENS_SIZE || "390x844")
  .split("x")
  .map(Number) as [number, number];
const PHONE = {
  viewport: { width: WIDTH, height: HEIGHT },
  deviceScaleFactor: 2,
  hasTouch: true,
  isMobile: true,
};
const KEYBOARD = { width: WIDTH, height: HEIGHT - 424 }; // the visible height with the keyboard up
const OUT = path.resolve(
  CLIENT,
  "..",
  "..",
  ".local",
  "screens",
  process.argv[2] || "after",
);
const HOME = "agents/ada/pod";
const log = (m: string) =>
  process.env.SCREENS_VERBOSE && console.error(`[screens] ${m}`);

assert.ok(
  existsSync(path.join(CLIENT, "dist", "index.html")),
  "build the app first: pnpm run build",
);
rmSync(OUT, { recursive: true, force: true });
mkdirSync(OUT, { recursive: true });

// The order of the set, whichever harness takes a shot first. Flow numbers are
// the owner's list: 1 sign in and the first channel, 2 an agent that asks (thread,
// Home and its count), 3 signing an agent in, 4 (retired: the working-tree changes),
// 5 a thread, 6 the + sheet, 7 run a workflow, 8 the board menu, 9 integrations (the card in Connectors, the line on your agent's page),
// 10 reconnecting / not there / signed out, 11 the computer, 12 search.
const ORDER = [
  "f01-sign-in",
  "f01-home-empty",
  "f01-new-channel-keyboard",
  "f01-first-post",
  "home",
  "team",
  "channel",
  "new-conversation",
  "f02-agent-asking",
  "f02-home-waiting",
  "f02-answered-done",
  "f03-agent-signin",
  "f05-thread",
  "f05-message-actions",
  "f06-plus-sheet",
  "f07-run-not-connected",
  "f07-run-permissions",
  "f07-run-form",
  "f07-runs",
  "f07-apps",
  "f07-app-search",
  "f07-app-connect",
  "f07-app-sign-in",
  "f07-app-button",
  "f07-app-file",
  "f07-agent-asks",
  "f07-app-manage",
  "f07-app-code",
  "f08-board-menu",
  "f08-second-board",
  "f09-permissions-card",
  "f09-permissions-half",
  "f09-permissions-manage",
  "f09-permissions-refused",
  "f09-agent-line",
  "f10-reconnecting",
  "f10-not-here",
  "f10-signed-out",
  "f11-agent",
  "home-review",
  "conversation-review",
  "review-page",
  "review-ask",
  "team-tasks",
  "person",
  "f12-search-results",
  "you",
  "connectors-first",
  "connectors-find",
  "connect-1-set-up",
  "connect-2-projects",
  "connect-2-requested",
  "connect-3-sign-in",
  "connect-cancelled",
  "connect-failed",
  "connect-expired",
  "connect-done",
  "connect-ask-manager",
  "connectors-managed",
  "connectors-agents",
  "connectors-teammate",
  "connectors-no-manager",
  "connectors-unavailable",
];
const done: string[] = [];
const skipped: string[] = [];
const wrong: string[] = [];

// One shot: `prepare` brings the page to the state, then the picture. A
// failure is reported and the next shot goes on.
async function shot(
  page: Page,
  name: string,
  prepare: (() => Promise<unknown>) | null = null,
) {
  assert.ok(ORDER.includes(name), `${name} is not in ORDER`);
  const file = `${String(ORDER.indexOf(name) + 1).padStart(2, "0")}-${name}.png`;
  try {
    if (prepare) await prepare();
    await sleep(500); // transitions and fonts
    await page.screenshot({ path: path.join(OUT, file) });
    done.push(file);
    for (const line of await auditPhone(page)) wrong.push(`${name}: ${line}`);
  } catch (e) {
    skipped.push(`${file}: ${messageOf(e).split("\n")[0]}`);
  }
}

async function phone(browser: Browser, h: Harness, user: string | null) {
  const context = await browser.newContext({ ...PHONE });
  // The sample logins are real GitHub names: never fetch their photos, so a shot shows initials only.
  await context.route("https://avatars.githubusercontent.com/**", (route) =>
    route.abort(),
  );
  if (user)
    await context.addCookies([
      { name: "e2e_user", value: user, url: h.appUrl },
    ]);
  const page = await context.newPage();
  page.on("pageerror", (e) =>
    console.error(`[${user || "anon"}] page error:`, e.message),
  );
  return { context, page };
}

// The phone's Home is the list of the board; wait for it to have read.
const home = async (page: Page, h: Harness) => {
  await page.goto(h.appUrl);
  await page.locator(id("sidebar")).waitFor({ timeout: 15000 });
};

// A long press, as a finger does it: touch down, hold, touch up.
async function longPress(
  context: BrowserContext,
  page: Page,
  locator: Locator,
) {
  const b = await locator.boundingBox();
  if (!b) throw new Error("nothing to press: the element is not on screen");
  const cdp = await context.newCDPSession(page);
  const point = {
    x: Math.round(b.x + Math.min(b.width - 8, 150)),
    y: Math.round(b.y + b.height / 2),
  };
  await cdp.send("Input.dispatchTouchEvent", {
    type: "touchStart",
    touchPoints: [point],
  });
  await sleep(750);
  await cdp.send("Input.dispatchTouchEvent", {
    type: "touchEnd",
    touchPoints: [],
  });
  await cdp.detach();
}

// ---- signed in, with the service: connections, notifications, sign-out ------------------

async function connected(browser: Browser) {
  const issuer = await startIssuer();
  const h = await startHarness({
    gateway: {
      users: { ghp_ada: { login: "ada", id: 1001 } },
      settings: { GATEWAY_CONNECT_SERVERS: JSON.stringify(servers(issuer)) },
      secrets: KEYS,
    },
  });
  try {
    const { context, page } = await phone(browser, h, "ada");
    await shot(page, "f09-permissions-card", async () => {
      await page.goto(`${h.appUrl}/you/connectors`);
      await page.locator(id("integrations")).waitFor({ timeout: 30000 });
      await page
        .locator(id("integrations"))
        .evaluate((el) => el.scrollIntoView({ block: "start" }));
    });
    // The first approval only (a person who stopped in the middle): the card says what is missing.
    await shot(page, "f09-permissions-half", async () => {
      await page.goto(`${h.appUrl}/connect/service/start`);
      await page.locator(id("connect-hint")).waitFor({ timeout: 30000 });
      await page
        .locator(id("integrations"))
        .evaluate((el) => el.scrollIntoView({ block: "start" }));
    });
    await shot(page, "f09-permissions-manage", async () => {
      await page.locator(id("connect-manage-toggle-service")).tap();
      await page.locator(id("connect-managing-service")).waitFor();
      await page
        .locator(id("integrations"))
        .evaluate((el) => el.scrollIntoView({ block: "start" }));
    });
    // The service says the team has no access: a disabled card with its sentence.
    await shot(page, "f09-permissions-refused", async () => {
      await page.locator(id("disconnect-service")).tap();
      await page.locator(id("disconnect-confirm")).tap();
      await page
        .locator(id("connect-status-service"))
        .filter({ hasText: "Not connected" })
        .waitFor({ timeout: 30000 });
      refuse.code = "ACCESS_REQUIRED";
      await page.locator(id("connect-service")).tap();
      await page.locator(id("connect-error")).waitFor({ timeout: 30000 });
      await page.goto(`${h.appUrl}/you/connectors`);
      await page
        .locator(id("connect-refused-service"))
        .waitFor({ timeout: 30000 });
      await page
        .locator(id("integrations"))
        .evaluate((el) => el.scrollIntoView({ block: "start" }));
    });
    // The agent's page holds only a line: the agents cannot use the service yet, and where to allow it.
    await shot(page, "f09-agent-line", async () => {
      await page.goto(`${h.appUrl}/you/agent`);
      await page.locator(id("connections-need")).waitFor({ timeout: 30000 });
    });
    refuse.code = null;
    await shot(page, "you", async () => {
      await page.goto(`${h.appUrl}/you`);
      await page.locator(id("you-connectors")).waitFor({ timeout: 10000 });
    });
    await shot(page, "f10-signed-out", async () => {
      await page.goto(`${h.appUrl}/you`);
      await page.locator(id("sign-out")).tap();
      await page.waitForURL((u) => u.pathname === "/login", { timeout: 15000 });
      await page.locator(id("login-github")).waitFor();
    });
    await context.close();
  } finally {
    refuse.code = null;
    await h.stop();
    await issuer.close();
  }
}

// ---- the team's own connectors: the list, and connecting GitHub, in every state of them -------

async function connectors(browser: Browser) {
  // The harness runs no tools server: what gateway says of one is given here, as connectors.e2e.ts does.
  const h = await startHarness({
    gateway: { users: { ghp_ada: { login: "ada", id: 1001 } } },
  });
  try {
    const { context, page } = await phone(browser, h, "ada");
    const at = `${h.appUrl}/account/${NAME}/con_1`;
    let list = hostedApps(["ada"], true);
    let read = 200;
    let held: unknown = { limited: false, apps: [], others: [] };
    const base = {
      id: "con_1",
      app: "GitHub",
      target: { app: "app_github", requirement: "account" },
    };
    const sign = (setup: object | null, ready = false) => ({
      ...base,
      status: "pending",
      methods: [
        {
          id: "oauth",
          kind: "sign-in",
          label: "GitHub",
          ready,
          ...(setup
            ? {
                setup: {
                  redirectUri: "https://hq.example/back",
                  guide: "",
                  clientId: "",
                  making: { by: "button", owners: ["acme"] },
                  ...setup,
                },
              }
            : {}),
        },
      ],
    });
    let connection: unknown = sign({});
    let ended = "cancelled";
    await context.route("**/connect", (route) =>
      route.fulfill({ json: HOSTED_ROWS }),
    );
    await context.route(`**/integrations/${NAME}**`, (route) => {
      const url = route.request().url();
      if (url.includes("/catalog"))
        return route.fulfill({
          json: {
            entries: [
              {
                id: "linear",
                name: "Linear",
                description: "Issues and projects",
                way: "sign-in",
              },
              {
                id: "notion",
                name: "Notion",
                description: "Pages and databases",
                way: "sign-in",
              },
            ],
          },
        });
      if (url.includes("/connections/"))
        return route.fulfill({ json: connection });
      return route.fulfill(
        read === 200
          ? { json: list }
          : {
              status: read,
              json: { error: "x", code: "upstream_unavailable" },
            },
      );
    });
    await context.route("**/tools/agents", (route) =>
      route.fulfill({ json: held }),
    );
    await context.route("**/tools/callback", (route) =>
      route.fulfill({
        json: { ended, integration: NAME, connection: "con_1" },
      }),
    );
    const settings = async (t: string) => {
      await page.goto(`${h.appUrl}/you/connectors`);
      await page.locator(id(t)).first().waitFor({ timeout: 30000 });
      await page
        .locator(id("integrations"))
        .evaluate((el) => el.scrollIntoView({ block: "start" }));
    };
    const step = async (name: string, address = at) => {
      await page.goto(address);
      await page
        .locator(`${id("account-step")}[data-step="${name}"]`)
        .waitFor({ timeout: 30000 });
    };
    await shot(page, "connectors-first", () => settings("starter-github"));
    await shot(page, "connectors-find", async () => {
      await page.locator(id(`connectors-all-${NAME}`)).tap();
      await page.locator(id("app-pick-linear")).waitFor({ timeout: 30000 });
    });
    await shot(page, "connect-1-set-up", () => step("setup"));
    connection = sign(
      {
        clientId: "c",
        install: {
          page: `${h.githubUrl}/i`,
          projects: ["acme/web", "acme/api"],
        },
      },
      true,
    );
    await shot(page, "connect-2-projects", () => step("projects"));
    await shot(page, "connect-2-requested", () =>
      step(
        "projects",
        `${h.appUrl}/account/installed?state=${NAME}/con_1&setup_action=request`,
      ),
    );
    connection = sign(null, true);
    await shot(page, "connect-3-sign-in", () => step("sign-in"));
    await shot(page, "connect-cancelled", () =>
      step("sign-in", `${h.appUrl}/account/return?error=access_denied&state=s`),
    );
    ended = "failed";
    await shot(page, "connect-failed", () =>
      step("sign-in", `${h.appUrl}/account/return?error=server_error&state=s`),
    );
    connection = { ...base, status: "expired" };
    await shot(page, "connect-expired", () => step("expired"));
    connection = { ...base, status: "completed", account: "@ada" };
    await shot(page, "connect-done", () => step("connected"));
    list = hostedApps(["bob"], false, [connector("GitHub", null)]);
    connection = sign(null);
    await shot(page, "connect-ask-manager", () => step("ask"));
    list = hostedApps(["ada"], true, [
      connector("GitHub", "@ada"),
      connector("Google", "ada@acme.example"),
      connector("Slack", null, true),
    ]);
    held = {
      limited: true,
      apps: [
        { id: "a", name: "GitHub", on: true, ready: true },
        { id: "b", name: "Google", on: false, ready: true },
        { id: "c", name: "Slack", on: false, ready: false },
      ],
      others: [],
    };
    await shot(page, "connectors-managed", () => settings("agents-may-now"));
    await shot(page, "connectors-agents", async () => {
      await page.locator(id("agents-may-change")).tap();
      await page.locator(id("agents-save")).scrollIntoViewIfNeeded();
    });
    list = hostedApps(["bob"], false, [
      connector("GitHub", null),
      connector("Google", "ada@acme.example"),
      connector("Slack", null, true),
    ]);
    await shot(page, "connectors-teammate", () =>
      settings("connector-connect-app_github"),
    );
    list = hostedApps([], false);
    await shot(page, "connectors-no-manager", () =>
      settings(`connectors-managers-${NAME}`),
    );
    read = 502;
    await shot(page, "connectors-unavailable", () =>
      settings("connectors-unshown"),
    );
    await context.close();
  } finally {
    await h.stop();
  }
}

// ---- signed in, with an integration: its workflows and its apps --------------------------------

async function runWorkflow(browser: Browser) {
  const svc = await startFakeIntegration();
  const h = await startHarness({
    gateway: {
      users: { ghp_ada: { login: "ada", id: 1001 } },
      ...declared(svc, { manage: true }),
    },
  });
  try {
    const { context, page } = await phone(browser, h, "ada");
    await page.goto(h.appUrl);
    await page.locator(id("sidebar")).waitFor({ timeout: 30000 });
    await page.goto(`${h.appUrl}/boards/e2e/team`);
    await page.locator(id("new-channel")).tap();
    await page.locator(id("new-name")).fill("runs");
    await page.locator(id("new-submit")).tap();
    await page
      .locator(id("channel-title"))
      .filter({ hasText: "#runs" })
      .waitFor({ timeout: 30000 });
    await shot(page, "f07-run-not-connected", async () => {
      await page.locator(id("composer-plus")).tap();
      await page.locator(id("composer-plus-run")).tap();
      await page.locator(id("run-connect")).waitFor({ timeout: 30000 });
    });
    await shot(page, "f07-run-permissions", async () => {
      await page.locator(id("run-connect-link")).tap();
      await page.waitForURL((u) => u.pathname === "/you/connectors", {
        timeout: 30000,
      });
      await page.locator(id("integrations")).waitFor({ timeout: 30000 });
      await page
        .locator(id("integrations"))
        .evaluate((el) => el.scrollIntoView({ block: "start" }));
    });
    await shot(page, "f07-run-form", async () => {
      // Allowed on You (the one Connect), then back to the channel.
      await page.locator(id(`connect-${NAME}`)).tap();
      await page.locator(id("connect-hint")).waitFor({ timeout: 30000 });
      await page.goto(`${h.appUrl}/boards/e2e/c/runs`);
      await page
        .locator(id("channel-title"))
        .filter({ hasText: "#runs" })
        .waitFor({ timeout: 30000 });
      await page.locator(id("composer-plus")).tap();
      await page.locator(id("composer-plus-run")).tap();
      await page
        .locator(id("run-workflow"))
        .selectOption(pick("pr-review"), { timeout: 30000 });
    });
    await shot(page, "f07-runs", async () => {
      await page
        .locator(id("run-field-url"))
        .fill("https://github.com/o/r/pull/7");
      await page.locator(id("run-submit")).tap();
      await page
        .locator(id("run-form"))
        .waitFor({ state: "detached", timeout: 30000 });
      await page.goto(`${h.appUrl}/you/automations`);
      await page
        .locator('[data-testid^="run-stop-"]')
        .first()
        .waitFor({ timeout: 30000 });
    });
    await shot(page, "f07-apps", async () => {
      await page.goto(`${h.appUrl}/you/connectors`);
      await page
        .locator(id(`connectors-all-${NAME}`))
        .waitFor({ timeout: 30000 });
      await page
        .locator(id("integrations"))
        .evaluate((el) => el.scrollIntoView({ block: "start" }));
    });
    await shot(page, "f07-app-search", async () => {
      await page.locator(id(`connectors-all-${NAME}`)).tap();
      await page.locator(id("app-pick-notion_db")).waitFor({ timeout: 30000 });
    });
    await shot(page, "f07-app-connect", async () => {
      svc.state.auth = { notion_db: WAYS };
      await page.locator(id("app-pick-notion_db")).tap();
      await page.locator(id("signin-id")).waitFor({ timeout: 30000 });
    });
    await shot(page, "f07-app-sign-in", async () => {
      await page.locator(id("account-other-way")).tap();
      await page.locator(id("form-token")).waitFor({ timeout: 30000 });
    });
    for (const [name, auth, shows] of [
      ["f07-app-button", MADE.button(h.githubUrl), "app-make"],
      ["f07-app-file", MADE.file, "app-file"],
    ] as const) {
      await shot(page, name, async () => {
        svc.state.auth = { notion_db: auth };
        await page.goto(`${h.appUrl}/you/connectors`);
        await page.locator(id(`connectors-all-${NAME}`)).tap();
        await page.locator(id("app-pick-notion_db")).tap();
        await page.locator(id(shows)).waitFor({ timeout: 30000 });
      });
    }
    await shot(page, "f07-agent-asks", async () => {
      await page.route("**/tools/approvals/**", (route) =>
        route.fulfill({ json: ASK }),
      );
      await page.goto(`${h.appUrl}/approve/apr_1?sessionId=s&grantId=g`);
      await page.locator(id("approve-ask")).waitFor({ timeout: 30000 });
    });
    await shot(page, "f07-app-manage", async () => {
      await page.goto(`${h.appUrl}/manage/${NAME}/apps/app_connector.github`);
      await page.locator(id("manage-schedules")).waitFor({ timeout: 30000 });
    });
    await shot(page, "f07-app-code", async () => {
      await page.locator(id("manage-code")).tap();
      await page.locator(id("code-file")).waitFor({ timeout: 30000 });
    });
    await context.close();
  } finally {
    await h.stop();
    await svc.close();
  }
}

// ---- open, with an agent that must sign in -----------------------------------------------

async function agentSignIn(browser: Browser) {
  const h = await startHarness();
  try {
    await h.startAgent("ada.pod", { signedOut: true, code: "good#code" });
    const { context, page } = await phone(browser, h, "ada");
    await shot(page, "f03-agent-signin", async () => {
      const asked = await h.board("ada").post(HOME, "please run the tests");
      await page.goto(`${h.appUrl}/boards/e2e/c/${HOME}?thread=${asked.id}`);
      await page.locator(id("login-open")).waitFor({ timeout: 30000 });
    });
    await context.close();
  } finally {
    await h.stop();
  }
}

// ---- open: the board, channels, an agent that asks, and the work it did -----------------

async function board(browser: Browser) {
  const h = await startHarness();
  try {
    // Signed out: the sign-in screen, with the way back to where the link pointed.
    const anon = await phone(browser, h, null);
    await shot(anon.page, "f01-sign-in", async () => {
      await anon.page.goto(`${h.appUrl}/boards/e2e/c/team`);
      await anon.page.locator(id("login")).waitFor({ timeout: 15000 });
    });
    await anon.context.close();

    const { context, page } = await phone(browser, h, "ada");
    await shot(page, "f01-home-empty", () => home(page, h));
    // The first channel, made with the keyboard up, and the first post.
    await shot(page, "f01-new-channel-keyboard", async () => {
      await page.goto(`${h.appUrl}/boards/e2e/team`);
      await page.locator(id("new-channel")).tap();
      await page.locator(id("new-name")).fill("team");
      await page.setViewportSize(KEYBOARD);
      await sleep(400);
    });
    await page.setViewportSize(PHONE.viewport);
    await shot(page, "f01-first-post", async () => {
      await page.locator(id("new-submit")).tap();
      await page
        .locator(id("channel-title"))
        .filter({ hasText: "#team" })
        .waitFor({ timeout: 15000 });
      await page
        .locator(id("composer"))
        .fill("Hello team, this is our first message.");
      await page.locator(id("composer-send")).tap();
      await page
        .locator(id("msg-body"))
        .filter({ hasText: "first message" })
        .waitFor({ timeout: 15000 });
    });

    // Something to read: a thread with replies, a second channel, an agent of ada's.
    const cy = h.board("cy");
    const standup = await cy.post(
      "team",
      "Standup at 10. Notes go in the thread, please.",
    );
    await cy.reply(standup.id, "Deploy is green, nothing to flag.");
    await h
      .board("bob")
      .reply(standup.id, "I will look at the failing preview after lunch.");
    await h.board("bob").post("team", "Lunch order closes at 11:30.");
    await cy.post("ops", "The deploy is out. Verified on staging.");
    await h.startAgent("ada.pod", {
      repo: "web",
      pod: true,
      write: { file: "README.md", text: "hello, rewritten by the agent\n" },
    });

    await shot(page, "home", async () => {
      await home(page, h);
      await page.locator(id("home-composer")).waitFor({ timeout: 20000 });
    });
    await shot(page, "team", async () => {
      await page.locator(id("tab-team")).tap();
      await page.locator(id("channel-team")).waitFor({ timeout: 10000 });
    });
    await shot(page, "channel", async () => {
      await page.goto(`${h.appUrl}/boards/e2e/c/team`);
      await page.locator(id("channel-title")).waitFor({ timeout: 10000 });
      await page.locator(id("msg-body")).first().waitFor({ timeout: 10000 });
    });
    await shot(page, "f05-thread", async () => {
      await page.goto(`${h.appUrl}/boards/e2e/c/team?thread=${standup.id}`);
      await page
        .locator(id("conversation"))
        .locator(id("msg-body"))
        .first()
        .waitFor({ timeout: 10000 });
    });
    await shot(page, "f05-message-actions", async () => {
      await page.goto(`${h.appUrl}/boards/e2e/c/team`);
      const msg = page
        .locator(id("message"))
        .filter({ hasText: "Standup at 10" })
        .first();
      await msg.waitFor({ timeout: 10000 });
      await longPress(context, page, msg);
      await page.locator(id("msg-actions")).waitFor({ timeout: 5000 });
    });
    await page.keyboard.press("Escape");
    await shot(page, "f06-plus-sheet", async () => {
      await page.goto(`${h.appUrl}/boards/e2e/c/team`);
      await page.locator(id("composer-plus")).tap();
      await page.locator(id("composer-plus-sheet")).waitFor({ timeout: 5000 });
    });
    await page.keyboard.press("Escape");

    // ada asks her agent; it stops on a question.
    await shot(page, "new-conversation", async () => {
      await page.goto(`${h.appUrl}/boards/e2e/c/${HOME}`);
      await page.locator(id("new-conversation")).waitFor({ timeout: 15000 });
    });
    const mine = await h.board("ada").post(HOME, "please update the readme");
    await until(
      async () =>
        (await h.board("ada").thread(mine.id)).find(
          (m) => m.labels && m.labels.ask === "permission" && !m.labels.answer,
        ),
      "the agent's question",
    );
    await shot(page, "f02-agent-asking", async () => {
      await page.goto(`${h.appUrl}/boards/e2e/c/${HOME}?thread=${mine.id}`);
      await page.locator(id("ask-allow")).waitFor({ timeout: 15000 });
    });
    await shot(page, "f02-home-waiting", async () => {
      await home(page, h);
      await page
        .locator('[data-testid^="need-ask:"][data-testid$="-allow"]')
        .waitFor({ timeout: 15000 });
    });
    // Answered from Home, as a person does; then the run finishes and leaves work behind.
    await page
      .locator('[data-testid^="need-ask:"][data-testid$="-allow"]')
      .tap();
    await until(
      async () =>
        (await h.board("ada").thread(mine.id)).some(
          (m) =>
            m.labels && (m.labels.run === "done" || m.labels.run === "failed"),
        ),
      "the run to finish",
    ).catch((e: unknown) => skipped.push(messageOf(e)));
    await sleep(1500); // the agent reports what it changed
    await shot(page, "f02-answered-done", async () => {
      await page.goto(`${h.appUrl}/boards/e2e/c/${HOME}?thread=${mine.id}`);
      await page
        .locator('[data-testid^="run-"]')
        .first()
        .waitFor({ timeout: 15000 });
    });

    await shot(page, "f11-agent", async () => {
      await page.goto(`${h.appUrl}/you/agent`);
      await page.locator(id("pod-devurl-ada.pod")).waitFor({ timeout: 15000 });
    });
    // A review ada's agent asks for: on Home, in its conversation, read and finished.
    const patch = [
      "diff --git a/src/start.js b/src/start.js",
      "--- a/src/start.js",
      "+++ b/src/start.js",
      "@@ -1,4 +1,5 @@",
      " export function start() {",
      "-  loadEverything();",
      "+  loadFirst('board');",
      "+  later(() => load('rest'));",
      "   return ready();",
      " }",
      "",
    ].join("\n");
    const made = await h.as("ada.pod")("POST", "/reviews", {
      repo: "web",
      title: "Open the board faster",
      summary:
        "The board shows at once, and the rest loads after it. I opened it ten times to be sure.",
      base: "main",
      head: "a".repeat(40),
      patch,
      files: [{ path: "src/start.js", status: "M", added: 2, removed: 1 }],
      asked_in: mine.id,
    });
    await shot(page, "home-review", async () => {
      await home(page, h);
      await page
        .locator(id(`need-review:${made.data.id}`))
        .waitFor({ timeout: 15000 });
    });
    await shot(page, "conversation-review", async () => {
      await page.locator(id(`need-review:${made.data.id}`)).tap();
      await page
        .locator(id(`review-card-${made.data.id}`))
        .waitFor({ timeout: 15000 });
      await page
        .locator(id(`review-card-${made.data.id}`))
        .scrollIntoViewIfNeeded();
    });
    await shot(page, "review-page", async () => {
      await page.goto(`${h.appUrl}/reviews/${made.data.id}`);
      await page.locator(id("review-see-code")).tap();
      await page.locator(id("line-src/start.js-new-3")).tap();
      await page
        .locator(id("review-draft-input"))
        .fill("What loads the rest when this fails?");
      await page.locator(id("review-draft-save")).tap();
      await page.locator(id("review-draft")).waitFor();
    });
    await shot(page, "review-ask", async () => {
      await page.locator(id("review-decide-changes_requested")).tap();
      await page.locator(id("review-note")).waitFor();
    });
    await page.keyboard.press("Escape");
    await h.board("ada")("POST", "/tasks", {
      channel: "team",
      text: "Write the release notes",
    });
    await shot(page, "team-tasks", async () => {
      await page.goto(`${h.appUrl}/boards/e2e/team`);
      await page.locator(id("task-list")).waitFor({ timeout: 15000 });
    });
    await shot(page, "person", async () => {
      await page.goto(`${h.appUrl}/team/ada`);
      await page
        .locator('[data-testid^="activity-"]')
        .first()
        .waitFor({ timeout: 20000 });
    });
    await shot(page, "f12-search-results", async () => {
      await home(page, h);
      await page.locator(id("open-search")).tap();
      await page.locator(`${id("search")} input`).fill("standup");
      await page.locator(`${id("search")} input`).press("Enter");
      await page
        .locator('[data-testid^="result-"]')
        .first()
        .waitFor({ timeout: 15000 });
    });
    await shot(page, "f08-board-menu", async () => {
      await page.goto(`${h.appUrl}/you`);
      await page.locator(id("board-switcher")).tap();
      await page.locator(id("board-sheet")).waitFor({ timeout: 5000 });
    });
    await shot(page, "f08-second-board", async () => {
      await page.locator(id("menu-new-board")).tap();
      await page.locator(id("new-name")).waitFor({ timeout: 5000 });
      await page.locator(id("new-name")).fill("design lab");
      await page.locator(id("new-submit")).tap();
      await page.waitForURL((u) => u.pathname === "/boards/design-lab/team", {
        timeout: 15000,
      });
      await page.locator(id("no-channels")).waitFor({ timeout: 15000 });
    });
    await shot(page, "f08-second-board-home", async () => {
      await page.locator(id("tab-home")).tap();
      await page.locator(id("home-composer")).waitFor({ timeout: 15000 });
    });
    await shot(page, "f10-not-here", async () => {
      await page.goto(`${h.appUrl}/boards/nope`);
      await page.locator(id("board-missing")).waitFor({ timeout: 15000 });
    });
    await shot(page, "f10-reconnecting", async () => {
      await page.goto(`${h.appUrl}/boards/e2e/c/team`);
      await page.locator(id("msg-body")).first().waitFor({ timeout: 15000 });
      await context.setOffline(true);
      h.dropConnections();
      await page.locator(id("offline")).waitFor({ timeout: 30000 });
    });
    await context.setOffline(false);
    await context.close();
  } finally {
    await h.stop();
  }
}

const browser = await launchBrowser(chromium, [
  "--use-fake-ui-for-media-stream",
  "--use-fake-device-for-media-stream",
]);
try {
  const phases: [string, (browser: Browser) => Promise<void>][] = [
    ["connectors", connectors],
    ["connected", connected],
    ["run workflow", runWorkflow],
    ["agent sign-in", agentSignIn],
    ["board", board],
  ];
  for (const [name, run] of phases) {
    if (process.env.SCREENS_ONLY && process.env.SCREENS_ONLY !== name) continue;
    try {
      log(`${name}: start`);
      await run(browser);
      log(`${name}: done`);
    } catch (e) {
      console.error(
        `${name} phase failed:`,
        e instanceof Error ? e.message : undefined,
      );
      process.exitCode = 1;
    }
  }
} finally {
  await browser.close();
}

console.log(`${done.length} screens in ${OUT}`);
for (const f of done.sort()) console.log(`  ${f}`);
if (skipped.length) {
  console.log("not taken:");
  for (const s of skipped) console.log(`  ${s}`);
}
if (wrong.length) {
  console.log("wrong on a phone:");
  for (const w of wrong.sort()) console.log(`  ${w}`);
}
