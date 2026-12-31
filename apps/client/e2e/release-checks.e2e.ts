// apps/client/e2e/release-checks.e2e.ts -- the release checks on a phone, against a real gateway and board: added and
// connected like any connector, turned on like any schedule, and then the tasks a check makes, handed to an agent or declined.
// The connectors are the fake of integration.ts; the check itself is the app's own code (gateway's src/release-check),
// run here against a made-up GitHub and posting to the address the app was given.
//
//   pnpm run build && pnpm run test:e2e
//
// RELEASES_SHOTS=<folder> keeps a picture of every step.

import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { chromium } from "playwright";
import type { Browser, Page } from "playwright";
import { id } from "./steps.ts";

import {
  GATEWAY,
  launchBrowser,
  startHarness,
  type Harness,
} from "./harness.ts";
import {
  NAME,
  declared,
  startFakeIntegration,
  type FakeIntegration,
} from "./integration.ts";
import { auditPhone } from "./phone-audit.ts";

interface Check {
  check(options: {
    fetch: (url: string, init?: RequestInit) => Promise<Response>;
    token: string;
    hq: string;
    lookAt: number;
    leaveOut: string[];
    now: number;
  }): Promise<{ suggested: number }>;
}
const { check } = (await import(
  path.join(GATEWAY, "src", "release-check", "check.ts")
)) as Check;
const { now, publicWorld } = (await import(
  path.join(GATEWAY, "test", "fake-releases.ts")
)) as { now: number; publicWorld: () => (url: string) => Response };

const WAIT = 8000;
let h: Harness;
let browser: Browser;
let svc: FakeIntegration;
let page: Page;

const tap = (t: string) => page.locator(id(t)).tap();
const see = (t: string, hasText?: string | RegExp) =>
  page
    .locator(id(t))
    .filter(hasText === undefined ? {} : { hasText })
    .first()
    .waitFor();
const app = () => svc.state.managed.made.at(-1)!;
let n = 0;
/** What is on the screen stands up to a phone, and is kept as a picture when asked for. */
async function look(name: string) {
  n += 1;
  if (process.env.RELEASES_SHOTS)
    await page.screenshot({
      path: path.join(process.env.RELEASES_SHOTS, `${n}-${name}.png`),
    });
  assert.deepEqual(await auditPhone(page), [], name);
}
/** The app at the connectors looks once, as its schedule or a press of Run now has it do. */
const lookOnce = () => {
  const world = publicWorld();
  const { address, key } = app().accounts.hq!;
  const hq = `${address}/${key}`;
  return check({
    now,
    token: "t",
    hq,
    lookAt: 12,
    leaveOut: [],
    fetch: async (url, init) => (url === hq ? fetch(url, init) : world(url)),
  });
};

before(async () => {
  svc = await startFakeIntegration();
  svc.state.who = "ada";
  // The team set GitHub up when it connected it, so nothing of that is asked again.
  svc.state.clients.push({
    id: "ocl_team",
    clientId: "team",
    clientSecret: null,
    issuer: "https://prv_github.example",
    revision: 1,
  });
  const tools = declared(svc, { manage: true });
  h = await startHarness({
    gateway: {
      users: { ghp_ada: { login: "ada", id: 1001 } },
      repos: ["acme/shop", "acme/site"],
      ...tools,
      secrets: { ...tools.secrets, GATEWAY_BROKER_SECRET: "e".repeat(64) },
    },
  });
  await h.startAgent("ada.pod");
  await h.board("ada")("POST", "/messages", {
    channel: "general",
    text: "Good morning",
  });
  browser = await launchBrowser(chromium);
  const context = await browser.newContext({
    timezoneId: "America/Sao_Paulo",
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 2,
    hasTouch: true,
    isMobile: true,
  });
  await context.addCookies([{ name: "e2e_user", value: "ada", url: h.appUrl }]);
  page = await context.newPage();
  page.setDefaultTimeout(WAIT);
  await page.goto(`${h.appUrl}/you/connectors`);
  await tap(`connect-${NAME}`);
  await page.locator(id(`connectors-${NAME}`)).waitFor();
});
after(async () => {
  await browser?.close();
  await h?.stop();
  await svc?.close();
});

test("a connector like the others: one of GitHub’s suggestions adds it, says whose account it takes, and goes on to GitHub", async () => {
  await tap(`connectors-all-${NAME}`);
  await see("app-pick-release-checks", /release worth taking/);
  await look("catalog");
  await tap("app-pick-github");
  await page.waitForURL(/\/account\/tools\/con_/);
  const connection = page.url().split("/").at(-1);
  await fetch(`${svc.url}/finish/${connection}`);
  await page.reload();
  await page.waitForURL(/\/manage\/tools\/apps\//);
  await see("manage-account", /Connected as/);
  await look("github");
  // Where most people meet it: the conversation with their agent, still empty, now has GitHub's lines.
  // The suggestions are of the team's own connectors: the fake is said to be those.
  await page.context().route("**/connect", async (route) => {
    const response = await route.fetch();
    const { servers } = (await response.json()) as { servers: object[] };
    await route.fulfill({
      response,
      json: { servers: servers.map((row) => ({ ...row, hosted: true })) },
    });
  });
  await page.goto(`${h.appUrl}/boards/${h.boardName}/c/agents/ada/pod`);
  await see("suggestion-0", /waiting for my review/);
  await look("suggested");
  await tap("suggestion-add");
  await see("account-whose", /by itself/);
  await page.getByText("Connect your own GitHub account.").waitFor();
  await look("connect");
  const [left] = await Promise.all([
    page.waitForEvent("framenavigated", (f) => f.url().includes("/finish/")),
    tap("account-signin"),
  ]);
  assert.match(left.url(), /\/finish\/con_app_made_1_github$/);
});

test("back from GitHub it is on and has looked once: nothing more to press", async () => {
  await page.goto(`${h.appUrl}/account/${NAME}/con_app_made_1_github`);
  await page.waitForURL(/\/manage\/tools\/apps\/app_made_1$/);
  await see("manage-account", /Connected as ada/);
  assert.equal(
    await page.locator('[data-testid^="account-remove-"]').count(),
    1,
    "the key it writes tasks with is not an account of anybody",
  );
  await see(
    "schedule-makeTasksForReleases",
    /Make tasks for releases[\s\S]*Every day at 02:12/,
  );
  assert.deepEqual([app().schedule.settings?.enabled, app().ran], [true, 1]);
  await look("on");
  assert.equal((await lookOnce()).suggested, 4);
});

test("the suggestions are tasks: one is declined, one is handed to my agent in its own thread", async () => {
  await page.goto(`${h.appUrl}/boards/${h.boardName}/team`);
  await see("task-list", /Security: upgrade traefik from 3\.3\.7 to 3\.8\.3/);
  await page.getByText("Give to my agent").first().waitFor();
  await look("tasks");
  const { tasks } = (await h.board("ada")("GET", "/tasks?channel=releases"))
    .data as unknown as {
    tasks: { message: { id: string; labels: Record<string, string> } }[];
  };
  const of = (key: string) =>
    tasks.find((t) => t.message.labels.release === key)!.message.id;
  await tap(`task-skip-${of("npm:react")}`);
  await page
    .locator(id(`task-${of("npm:react")}`))
    .waitFor({ state: "detached" });
  await tap(`task-ask-${of("image:traefik")}`);
  await page.waitForURL((u) => u.search.includes("thread="));
  await page.getByText("please look at this release").first().waitFor();
  await page.getByText("Release checks", { exact: true }).first().waitFor();
  await page.getByText("@ada/pod", { exact: true }).first().waitFor();
  await look("asked");
  const thread = (
    await h.board("ada")("GET", `/messages/${of("image:traefik")}`)
  ).data;
  assert.match(JSON.stringify(thread), /please look at this release/);
});

test("removed like the others, and the tasks stay", async () => {
  await page.goto(`${h.appUrl}/you/connectors`);
  await see("connector-said-app_made_1", "Connected as ada");
  await tap("connector-open-app_made_1");
  await tap("manage-remove");
  await tap("manage-remove-yes");
  await page.locator(id("connector-app_made_1")).waitFor({ state: "detached" });
  await see(`connectors-${NAME}`);
  assert.equal(svc.state.managed.made.length, 0);
  const { tasks } = (await h.board("ada")("GET", "/tasks?channel=releases"))
    .data as unknown as { tasks: unknown[] };
  assert.ok(tasks.length > 0);
});
