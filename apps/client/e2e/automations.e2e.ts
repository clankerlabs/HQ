// apps/client/e2e/automations.e2e.ts -- automations on a phone, against a real gateway, a real runner with the fake coding
// agent, and the fake integration: asked for in words and turned on with one tap in the answer; the one page where all of
// them are started, paused and deleted; and a connector's scheduled run that waits for a yes, answered on Home. What the
// tools server says of that run is given here (the harness runs none); the gateway's part is its own tests' to prove.
//
//   pnpm run build && pnpm run test:e2e        SHOT_DIR=<folder> keeps a picture of each step

import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { chromium } from "playwright";
import type { Browser, BrowserContext, Page } from "playwright";
import { id } from "./steps.ts";

import type { Approval, Automation, WaitingRun } from "../src/api/answers.ts";
import { launchBrowser, startHarness } from "./harness.ts";
import type { AgentHandle, Harness } from "./harness.ts";
import { NAME, declared, startFakeIntegration } from "./integration.ts";
import type { FakeIntegration } from "./integration.ts";
import { auditPhone } from "./phone-audit.ts";

const WANTS =
  "Look at the last day of changes and tests, and tell me what broke.";
const PROPOSES = `Each weekday at 9 I will look at what broke and tell you here.\n\n\`\`\`automation\n${JSON.stringify({ text: WANTS, days: [1, 2, 3, 4, 5], time: "09:00" })}\n\`\`\``;
let h: Harness;
let svc: FakeIntegration;
let agent: AgentHandle;
let browser: Browser;
let context: BrowserContext;
let page: Page;

before(async () => {
  process.env.FAKE_ACP_SAY = PROPOSES;
  process.env.FAKE_ACP_SAY_BY = "4";
  svc = await startFakeIntegration();
  h = await startHarness({
    gateway: {
      users: { ghp_ada: { login: "ada", id: 1001 } },
      ...declared(svc, { manage: true }),
    },
  });
  agent = await h.startAgent("ada.pod", { mode: "say" });
  browser = await launchBrowser(chromium);
  context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 2,
    hasTouch: true,
    isMobile: true,
    timezoneId: "Europe/Madrid",
    locale: "en-US",
  });
  await context.route("https://avatars.githubusercontent.com/**", (route) =>
    route.abort(),
  );
  await context.addCookies([{ name: "e2e_user", value: "ada", url: h.appUrl }]);
  page = await context.newPage();
  page.setDefaultTimeout(20_000);
  page.on("pageerror", (e) => console.error("page error:", e.message));
});
after(async () => {
  await browser?.close();
  await h?.stop();
  await svc?.close();
  delete process.env.FAKE_ACP_SAY;
  delete process.env.FAKE_ACP_SAY_BY;
});

const tap = (t: string) => page.locator(id(t)).tap();
const see = (t: string, hasText?: string | RegExp) =>
  page
    .locator(id(t))
    .filter(hasText === undefined ? {} : { hasText })
    .first()
    .waitFor();
const gone = (t: string) => page.locator(id(t)).waitFor({ state: "detached" });
async function shot(name: string) {
  await page.waitForTimeout(400);
  if (process.env.SHOT_DIR)
    await page.screenshot({ path: `${process.env.SHOT_DIR}/${name}.png` });
  assert.deepEqual(await auditPhone(page), [], name);
}
const list = async (): Promise<Automation[]> =>
  (
    await page.evaluate(() =>
      fetch("/b/e2e/x/automations").then((r) => r.json()),
    )
  ).automations;

test("asked for in words, turned on with one tap in the answer", async () => {
  await page.goto(h.appUrl);
  await page
    .locator(id("home-composer"))
    .fill("Every weekday at 9, tell me what broke");
  await shot("1-ask");
  await tap("home-composer-send");
  await see("automation-turn-on");
  await see("automation-when", "Weekdays at 09:00");
  assert.equal(
    await page.locator(id("conversation")).getByText('"days"').count(),
    0,
    "the block itself does not show",
  );
  assert.ok(
    agent.prompts().at(-1)?.text.includes("```automation"),
    "the agent was told how to propose one",
  );
  assert.deepEqual(await list(), [], "the agent only proposed it");
  await shot("2-turn-on");
  await tap("automation-turn-on");
  await see("automation-on");
  await shot("3-on");
  const [made, ...rest] = await list();
  assert.deepEqual(
    [made?.text, made?.days, made?.time, made?.zone, made?.on, rest],
    [WANTS, [1, 2, 3, 4, 5], "09:00", "Europe/Madrid", true, []],
  );
  await page.reload();
  await see("automation-on");
});

test("You, Automations: the one place to pause it, run it now and delete it, beside the timers of the connectors", async () => {
  await tap("automation-list");
  const [mine] = await list();
  const row = `automation-${mine?.id}`;
  await see(row, /Look at the last day/);
  await page.goto(`${h.appUrl}/you/connectors`);
  await tap(`connect-${NAME}`);
  await see(`connectors-${NAME}`);
  await page.goto(`${h.appUrl}/you/automations`);
  await see("timer-app_connector.github-dailyDigest", /Every day at/);
  await see("automation-new");
  await see("automation-start");
  await shot("4-list");
  await tap("timer-app_connector.github-dailyDigest-on");
  await page
    .locator(
      `${id("timer-app_connector.github-dailyDigest-on")}[data-state="checked"]`,
    )
    .waitFor();
  await tap(`${row}-on`);
  await page.locator(`${id(`${row}-on`)}[data-state="unchecked"]`).waitFor();
  assert.equal((await list())[0]?.on, false);
  await tap(row);
  await shot("5-one");
  await tap(`${row}-now`);
  await see("conversation", WANTS);
  await see("automation-ask");
  assert.ok(
    agent
      .prompts()
      .some((p) => p.text.includes("wrote to you") && p.text.includes(WANTS)),
  );
  await page.goto(`${h.appUrl}/you/automations`);
  await tap(row);
  await tap(`${row}-remove`);
  await tap(`${row}-remove-yes`);
  await gone(row);
  assert.deepEqual(await list(), []);
  await tap("automation-new");
  assert.equal(
    await page.locator(id("composer")).inputValue(),
    "Every weekday at 9, ",
  );
});

test("a connector’s scheduled run that waits for a yes is on Home, with all it is about to do, and Allow", async () => {
  let waiting: WaitingRun[] = [
    {
      run: "srun_1",
      app: "app_mail",
      name: "Mail",
      schedule: "sendWeeklyReport",
    },
  ];
  const ask: Approval = {
    status: "pending",
    approval: true,
    app: "Mail",
    tool: "send_email",
    input: { to: "team@example.com", subject: "What we shipped this week" },
    fields: [],
    remember: [],
    expiresAt: null,
  };
  const answers: unknown[] = [];
  await context.route("**/connect", async (route) => {
    const r = await route.fetch();
    const body = await r.json();
    return route.fulfill({
      response: r,
      json: {
        ...body,
        servers: body.servers.map((s: object) => ({ ...s, hosted: true })),
      },
    });
  });
  await context.route("**/tools/**", (route) => {
    const at = new URL(route.request().url()).pathname;
    if (at === "/tools/waiting") return route.fulfill({ json: { waiting } });
    if (at !== "/tools/runs/srun_1")
      return route.fulfill({
        status: 404,
        json: { error: "x", code: "not_found" },
      });
    if (route.request().method() === "GET") return route.fulfill({ json: ask });
    answers.push(route.request().postDataJSON());
    waiting = [];
    return route.fulfill({ json: { status: "answered" } });
  });
  await page.goto(h.appUrl);
  await see("need-run-srun_1", /Send weekly report/);
  await see("need-run-srun_1-wants", /What we shipped this week/);
  await see("suggestions");
  await shot("6-home");
  await tap("need-run-srun_1-allow");
  await gone("need-run-srun_1");
  assert.deepEqual(answers, [{ action: "accept", content: {} }]);
});
