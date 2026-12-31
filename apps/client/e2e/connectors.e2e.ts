// apps/client/e2e/connectors.e2e.ts -- the team's connectors on a phone, from the list in Settings to a connected GitHub, as
// a manager and as somebody who is not. The harness runs no tools server, so what gateway says of one is given here
// (gateway's own suites hold it to that: test/tools-person.test.ts, test/integrations.test.ts), and GitHub is a page
// this test answers. Every state has one thing to do next and a way out, which `wayOn` holds each of them to.
//
//   pnpm run build && pnpm run test:e2e

import test, { after, before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { chromium, devices } from "playwright";
import type { Browser, BrowserContext, Page } from "playwright";
import { PHONE, id } from "./steps.ts";

import type {
  AccountConnection,
  AgentsApps,
  SignInSetup,
} from "../src/api/answers.ts";
import { launchBrowser, startHarness } from "./harness.ts";
import type { AgentHandle, Harness } from "./harness.ts";
import { HOSTED_ROWS, NAME, connector, hostedApps } from "./integration.ts";
import { auditPhone } from "./phone-audit.ts";

const WAIT = 30000;
const CON = "con_1";
/** SUGGESTIONS_SHOTS=<folder> keeps a picture of the suggestions. */
const shot = async (name: string) =>
  void (
    process.env.SUGGESTIONS_SHOTS &&
    (await page.screenshot({
      path: `${process.env.SUGGESTIONS_SHOTS}/${name}.png`,
    }))
  );
const PATH = `/account/${NAME}/${CON}`;

let h: Harness;
let browser: Browser;
let context: BrowserContext;
let page: Page;

/** What gateway would say now, and what it was asked. */
const now = {
  apps: hostedApps(["ada"], true),
  linked: 200,
  read: 200,
  connection: {} as AccountConnection,
  held: { limited: false, apps: [], others: [] } as AgentsApps,
  did: [] as string[],
};

before(async () => {
  h = await startHarness({
    gateway: { users: { ghp_ada: { login: "ada", id: 1001 } } },
  });
  browser = await launchBrowser(chromium);
});
after(async () => {
  await browser?.close();
  await h?.stop();
});
beforeEach(async () => {
  Object.assign(now, {
    apps: hostedApps(["ada"], true),
    linked: 200,
    read: 200,
    connection: signingIn(),
    held: { limited: false, apps: [], others: [] },
    did: [],
  });
  await phoneAt(h);
});

/** A phone, signed in as ada at `on`, for which gateway and GitHub answer what `now` says. */
async function phoneAt(on: Harness, more: { userAgent?: string } = {}) {
  await context?.close();
  context = await browser.newContext({
    viewport: PHONE,
    hasTouch: true,
    isMobile: true,
    ...more,
  });
  await context.addCookies([
    { name: "e2e_user", value: "ada", url: on.appUrl },
  ]);
  await context.route("**/connect", (route) =>
    route.fulfill(
      now.linked === 200
        ? { json: HOSTED_ROWS }
        : {
            status: now.linked,
            json: { error: "x", code: "connectors_unavailable" },
          },
    ),
  );
  await context.route("**/connect/team-tools", (route) => {
    now.did.push(`${route.request().method()} link`);
    return route.fulfill({ status: 204 });
  });
  await context.route(`**/integrations/${NAME}**`, async (route) => {
    const at = new URL(route.request().url());
    const does = `${route.request().method()} ${at.pathname.split(`/integrations/${NAME}`)[1]}`;
    if (does === "GET ")
      return route.fulfill(
        now.read === 200
          ? { json: now.apps }
          : {
              status: now.read,
              json: { error: "x", code: "upstream_unavailable" },
            },
      );
    if (does === "GET /catalog")
      return route.fulfill({
        json: {
          entries: [
            { id: "github", name: "GitHub", description: "", way: "sign-in" },
            {
              id: "ghe",
              name: "GitHub Enterprise",
              description: "",
              way: "token",
            },
          ],
        },
      });
    if (does.startsWith("GET /connections/"))
      return route.fulfill({ json: now.connection });
    now.did.push(does);
    if (does === "POST /apps") {
      now.apps = hostedApps(["ada"], true, [connector("GitHub", null)]);
      return route.fulfill({ status: 201, json: connector("GitHub", null) });
    }
    if (does.endsWith("/accounts/account"))
      return route.fulfill({ status: 201, json: now.connection });
    if (does.endsWith("/sign-in"))
      return route.fulfill({
        json: { status: "pending", url: `${h.githubUrl}/authorize` },
      });
    if (does.endsWith("/app"))
      return route.fulfill({
        json: { to: `${h.githubUrl}/make`, manifest: { name: "HQ" } },
      });
    if (does.endsWith("/app/made"))
      now.connection = signingIn({
        clientId: "cid",
        install: {
          page: `${h.githubUrl}/install`,
          projects: ["acme/web", "acme/api"],
        },
      });
    if (does.endsWith("/app/installed"))
      now.connection = signingIn({ clientId: "cid" });
    return route.fulfill({ status: 204 });
  });
  await context.route("**/tools/agents", (route) => {
    const said = route.request().postData();
    if (said) now.did.push(said);
    return route.fulfill({ json: now.held });
  });
  await context.route(`${h.githubUrl}/**`, (route) =>
    route.fulfill({
      contentType: "text/html",
      body: "<title>GitHub</title>GitHub",
    }),
  );
  page = await context.newPage();
  page.setDefaultTimeout(WAIT);
}

const app = {
  id: CON,
  app: "GitHub",
  target: { app: "app_github", requirement: "account" },
};
/** GitHub's connection for a manager: `setup` is how far the team's own app is; without one it is somebody else's to do. */
function signingIn(
  setup?: Partial<SignInSetup> | null,
  ready = !!setup?.clientId,
): AccountConnection {
  const all = {
    redirectUri: "https://hq.example/back",
    guide: "",
    clientId: "",
    making: { by: "button" as const, owners: ["acme"] },
    ...setup,
  };
  return {
    ...app,
    status: "pending",
    methods: [
      {
        id: "oauth",
        kind: "sign-in",
        label: "GitHub",
        ready,
        ...(setup === null ? {} : { setup: all }),
      },
    ],
  };
}

const tap = (t: string) => page.locator(id(t)).tap();
const see = (t: string, hasText?: string | RegExp) =>
  page
    .locator(id(t))
    .filter(hasText === undefined ? {} : { hasText })
    .first()
    .waitFor();
const open = (path: string) => page.goto(`${h.appUrl}${path}`);
const atGitHub = () =>
  page.waitForURL((u) => u.origin === new URL(h.githubUrl).origin);
/** The page is at `step`, and there is something to press on it, a way out, and nothing wrong for a finger. */
async function wayOn(
  step: AccountConnection["status"] | string,
  stop?: string,
) {
  await page.locator(`${id("account-step")}[data-step="${step}"]`).waitFor();
  if (stop)
    await page.locator(`${id("account-stop")}[data-stop="${stop}"]`).waitFor();
  else assert.equal(await page.locator(id("account-stop")).count(), 0);
  const said = await page.locator(id("account-step")).innerText();
  assert.match(said, /GitHub/, "the connector is named");
  assert.ok(
    (await page
      .locator(
        `${id("account-step")} button:enabled, ${id("account-step")} a[href]`,
      )
      .count()) >= 1,
    `${step}: something to press`,
  );
  assert.ok(
    (await page
      .locator(`${id("account-not-now")}, ${id("account-leave")}`)
      .count()) >= 1,
    `${step}: a way out`,
  );
  assert.deepEqual(await auditPhone(page), [], `${step}: right for a finger`);
}

test("a manager goes from the list to a connected GitHub with one page of ours before it, and every way back from GitHub says where they are", async () => {
  await open("/you/connectors");
  await see("starter-github");
  for (const s of ["starter-google", "starter-slack"]) await see(s);
  now.connection = signingIn({});
  await tap("starter-connect-github");
  await page.waitForURL((u) => u.pathname === PATH);
  assert.deepEqual(
    now.did,
    ["POST /apps", "POST /apps/app_github/accounts/account"],
    "added, then its account: one press",
  );

  await wayOn("setup");
  await tap("app-make");
  await atGitHub();
  await page.goBack();
  await wayOn("setup", "unfinished");
  await tap("app-make");
  await atGitHub();
  // Made: on to its projects there, with nothing to press here.
  await open(`${PATH}/app?code=c&state=s`);
  await atGitHub();
  assert.equal(new URL(page.url()).pathname, "/install");
  await page.goBack();
  await wayOn("projects", "unfinished");
  await see("account-projects", /acme\/web, acme\/api/);
  await open(`/account/installed?state=${NAME}/${CON}&setup_action=request`);
  await wayOn("projects", "requested");
  await tap("projects-choose");
  await atGitHub();
  // Chosen: on to the sign-in.
  await open(`/account/installed?state=${NAME}/${CON}&setup_action=install`);
  await atGitHub();
  assert.equal(new URL(page.url()).pathname, "/authorize");
  await page.goBack();
  await wayOn("sign-in", "unfinished");
  await see("account-whose", /Only you/);
  for (const ended of ["cancelled", "failed"]) {
    await context.route("**/tools/callback", (route) =>
      route.fulfill({ json: { ended, integration: NAME, connection: CON } }),
    );
    await open("/account/return?error=access_denied&state=s");
    await wayOn("sign-in", ended);
    await see("account-signin", "Try again");
  }
  now.connection = { ...app, status: "completed", account: "@ada" };
  await context.route("**/tools/callback", (route) =>
    route.fulfill({
      json: { ended: "connected", integration: NAME, connection: CON },
    }),
  );
  await open("/account/return?code=c&state=s");
  await wayOn("connected");
  await see("account-connected", "GitHub is connected as @ada.");
  await see("account-agents", "Your agents can use it now.");

  now.apps = hostedApps(["ada"], true, [connector("GitHub", "@ada")]);
  await tap("account-leave");
  await see("connector-said-app_github", "Connected as @ada");
  assert.equal(await page.locator(id("starter-github")).count(), 0);
  assert.equal(
    await page.locator(id("connector-connect-app_github")).count(),
    0,
  );
});

test("Connect is one press for somebody who only signs in; an account for everyone says so first; what is not set up is asked for", async () => {
  now.connection = signingIn(null, true);
  now.apps = hostedApps(["bob"], false, [connector("GitHub", null)]);
  await open("/you/connectors");
  await tap("connector-connect-app_github");
  await atGitHub();
  await page.goBack();
  await wayOn("sign-in", "unfinished");
  await page.reload();
  await wayOn("sign-in", "unfinished"); // it went by itself once, for that press
  now.apps = hostedApps(["ada"], true, [connector("GitHub", null, true)]);
  await open("/you/connectors");
  await tap("connector-connect-app_github");
  await see("account-whose", /Everyone here/);
  now.connection = signingIn(null, false);
  now.apps = hostedApps(["bob"], false, [connector("GitHub", null)]);
  await open(PATH);
  await page.locator(`${id("account-step")}[data-step="ask"]`).waitFor();
  await see("account-ask", "GitHub is not set up for your team yet.");
  await see("ask-manager-words", "Ask @bob");
});

test("one that took too long starts again; one that cannot be read is tried again", async () => {
  now.connection = { ...app, status: "expired" };
  await open(PATH);
  await page.locator(`${id("account-step")}[data-step="expired"]`).waitFor();
  now.connection = { ...signingIn(null, true), id: "con_2" };
  await tap("account-start");
  await page.waitForURL((u) => u.pathname === `/account/${NAME}/con_2`);
  await wayOn("sign-in");
  now.read = 502;
  await page.reload();
  await see("account-page-problem");
  now.read = 200;
  await tap("account-again");
  await wayOn("sign-in");
});

test("the list: every line has one thing to do; when it cannot be shown it says so and is tried again; without a manager it says what is missing", async () => {
  now.apps = hostedApps(["bob", "cat"], false, [
    connector("GitHub", null),
    connector("Slack", null, true),
    connector("Google", "ada@acme.example"),
  ]);
  await open("/you/connectors");
  await see("connector-connect-app_github", "Connect");
  await see(
    "connector-app_slack",
    /Not set up for your team yet[\s\S]*Ask @bob/,
  );
  await see("connector-app_google", "Connected as ada@acme.example");
  assert.equal(
    await page.locator(id(`connectors-managers-${NAME}`)).count(),
    0,
    "who to ask is on the line already",
  );
  assert.equal(await page.locator(id(`connectors-all-${NAME}`)).count(), 0);
  assert.deepEqual(await auditPhone(page), []);

  now.linked = 502;
  await page.reload();
  await see("connectors-unshown", /can’t show your connectors right now/);
  now.linked = 200;
  now.read = 502;
  await Promise.all([
    page.waitForResponse(
      (r) =>
        new URL(r.url()).pathname === `/integrations/${NAME}` &&
        r.status() === 502,
    ),
    tap("connectors-again"),
  ]);
  await see("connectors-unshown", /can’t show your connectors right now/);
  now.read = 200;
  now.apps = hostedApps([], false);
  await tap("connectors-again");
  await see(`connectors-managers-${NAME}`, /Nobody can set up connectors yet/);
  assert.equal(
    await page.locator('[data-testid^="starter-"]').count(),
    0,
    "no lines that nobody can press",
  );
});

test("what agents may use: all, some or none; the link ends before the choice is saved, and none is a choice like another", async () => {
  now.apps = hostedApps(["ada"], true, [connector("GitHub", "@ada")]);
  now.held = {
    limited: false,
    apps: [
      { id: "a", name: "GitHub", on: true, ready: true },
      { id: "b", name: "Slack", on: true, ready: false },
    ],
    others: [],
  };
  await open("/you/connectors");
  await see("agents-may-now", "All connectors");
  await tap("agents-may-change");
  await tap("agents-some");
  assert.ok(
    await page.locator(id("agents-app-b")).isDisabled(),
    "one without the person’s account cannot be given",
  );
  await tap("agents-save");
  await see("agents-problem", /at least one connector/);
  assert.deepEqual(now.did, []);
  await page.locator(id("agents-app-a")).check();
  now.held = {
    ...now.held,
    limited: true,
    apps: now.held.apps.map((a) => ({ ...a, on: a.id === "a" })),
  };
  await tap("agents-save");
  await see("agents-may-now", "1 of 2 connectors");
  assert.deepEqual(now.did, ["DELETE link", '{"apps":["a"]}']);
  await tap("agents-may-change");
  await tap("agents-none");
  now.held = {
    ...now.held,
    apps: now.held.apps.map((a) => ({ ...a, on: false })),
  };
  await tap("agents-save");
  await see("agents-may-now", "No connectors");
  assert.deepEqual(
    now.did.slice(2),
    ['{"apps":[]}'],
    "from a list to another, the link stays",
  );

  // Connected while agents are held to a list: they get it with one more press, and not before.
  now.connection = { ...app, status: "completed", account: "@ada" };
  await open(PATH);
  await see("account-agents", /not among them/);
  await tap("account-let");
  assert.equal(now.did.at(-1), '{"apps":["app_github"]}');
});

test("an agent that needs an account shows it in the conversation; once connected it is told to go on, there; Not now tells it to go on without", async () => {
  // A pod's agent needs no more than a board, so it answers at a gateway anybody may enter.
  const team = await startHarness();
  const open = (path: string) => page.goto(`${team.appUrl}${path}`);
  let agent: AgentHandle | undefined;
  try {
    await phoneAt(team);
    agent = await team.startAgent("ada.pod");
    now.connection = signingIn(null, true);
    now.apps = hostedApps(["ada"], true, [connector("GitHub", null)]);
    // The agent repeats what it read, so its answer has the address the connectors give an agent.
    const ask = async () => {
      await open("/boards/e2e/c/agents/ada/pod");
      await see("new-conversation");
      await page
        .locator(id("composer"))
        .fill(`open https://tools.example/org/acme/connections/${CON} please`);
      await tap("composer-send");
      await tap("ask-deny");
      await page.locator(`${id("run-state")}[data-state="done"]`).waitFor();
      await see("connect-ask", "Claude Code needs GitHub.");
    };
    await ask();
    const thread = new URL(page.url());
    assert.deepEqual(await auditPhone(page), []);
    await tap("connect-ask-connect");
    await atGitHub();
    now.connection = { ...app, status: "completed", account: "@ada" };
    await context.route("**/tools/callback", (route) =>
      route.fulfill({
        json: { ended: "connected", integration: NAME, connection: CON },
      }),
    );
    await open("/account/return?code=c&state=s");
    await see("account-leave", "Go on with your agent");
    await tap("account-leave");
    await page.waitForURL(
      (u) => u.pathname === thread.pathname && u.search === thread.search,
    );
    await page
      .locator(id("msg-body"))
      .filter({ hasText: "GitHub is connected. Please go on." })
      .waitFor();
    await see("connect-ask", "GitHub is connected as @ada.");
    await page.reload();
    await see("connect-ask", "GitHub is connected as @ada.");
    assert.equal(
      await page
        .locator(id("msg-body"))
        .filter({ hasText: "Please go on." })
        .count(),
      1,
      "told once",
    );
    assert.equal(await page.locator(id("connect-ask-go-on")).count(), 0);

    // It went on, and asks again as this one always does.
    await tap("ask-deny");
    await page.locator(id("ask-deny")).waitFor({ state: "detached" });
    now.connection = signingIn(null, true);
    await ask();
    await tap("connect-ask-not-now");
    await page
      .locator(id("msg-body"))
      .filter({ hasText: "Please go on without it." })
      .waitFor();
    await page
      .locator(id("connect-ask-not-now"))
      .waitFor({ state: "detached" });
    await see("connect-ask-connect"); // it can still be connected later
  } finally {
    await context.close(); // a page that is open keeps the gateway up
    await agent?.stop();
    await team.stop();
  }
});

test("the first time on Home: three things, GitHub connected from there, each ticked when it is true; put away, they stay away", async () => {
  await phoneAt(h, { userAgent: devices["iPhone 13"].userAgent });
  await open("/");
  const step = (name: string, done = false) =>
    page.locator(`${id(`first-step-${name}`)}[data-done="${done}"]`).waitFor();
  for (const s of ["ask", "connect", "phone"]) await step(s);
  await see("first-step-ask", /not on yet/); // no agent of ada's here
  assert.deepEqual(await auditPhone(page), []);
  await tap("first-step-open-phone");
  await see("first-step-phone", /Add to Home Screen/);
  now.connection = signingIn(null, true);
  await tap("first-step-open-connect");
  assert.deepEqual(await auditPhone(page), []);
  await tap("starter-connect-github");
  await atGitHub();
  now.connection = { ...app, status: "completed", account: "@ada" };
  now.apps = hostedApps(["ada"], true, [connector("GitHub", "@ada")]);
  await context.route("**/tools/callback", (route) =>
    route.fulfill({
      json: { ended: "connected", integration: NAME, connection: CON },
    }),
  );
  await open("/account/return?code=c&state=s");
  await wayOn("connected");
  await open("/");
  await step("connect", true);
  await tap("first-steps-hide");
  await page.locator(id("first-steps")).waitFor({ state: "detached" });
  await page.reload();
  await see("sidebar");
  assert.equal(await page.locator(id("first-steps")).count(), 0);
});

test("the first time on Home for a teammate: who to ask for GitHub; an example is asked with one tap, which ticks the first", async () => {
  const team = await startHarness();
  let agent: AgentHandle | undefined;
  try {
    await phoneAt(team);
    agent = await team.startAgent("ada.pod");
    now.apps = hostedApps(["bob"], false, []);
    await page.goto(`${team.appUrl}/`);
    await tap("first-step-open-connect");
    await see("first-step-connect", /Ask @bob/);
    await tap("first-step-open-ask");
    await tap("first-steps-example-0");
    await see("conversation-title", "Tell me what this project does.");
    await page
      .locator(id("msg-body"))
      .filter({ hasText: "what this project does" })
      .waitFor();
    await page.goto(`${team.appUrl}/`);
    await page.locator(`${id("first-step-ask")}[data-done="true"]`).waitFor();
    // Home itself takes the next one, and says where each stands.
    const line = (group: string, title: string) =>
      page.locator(`${id(`home-${group}`)} li`).filter({ hasText: title });
    await line("needs", "Tell me what this project does.").waitFor();
    await page.locator(id("home-composer")).fill("Fix the login page");
    assert.deepEqual(await auditPhone(page), []);
    await tap("home-composer-send");
    await see("conversation-title", "Fix the login page");
    await page
      .locator(id("msg-body"))
      .filter({ hasText: "Fix the login page" })
      .waitFor();
    await tap("pane-back");
    await line("needs", "Tell me what this project does.")
      .locator("button")
      .first()
      .tap();
    await tap("ask-deny");
    await tap("pane-back");
    await line("done", "Tell me what this project does.").waitFor();
  } finally {
    await context.close();
    await agent?.stop();
    await team.stop();
  }
});

test("an empty conversation suggests what to ask: general lines, then GitHub’s own once it is connected; one tap asks, and they are gone", async () => {
  const team = await startHarness();
  try {
    await phoneAt(team);
    // Known, and off: what is asked waits for it, and no answer is on its way when the test ends.
    await (await team.startAgent("ada.pod")).stop();
    now.apps = hostedApps(["ada"], true, [connector("GitHub", null)]);
    await page.goto(`${team.appUrl}/`);
    await tap("first-steps-hide");
    await see("suggestion-0", "Tell me what this project does.");
    await shot("home");
    assert.deepEqual(await auditPhone(page), []);
    await page.goto(`${team.appUrl}/boards/e2e/c/agents/ada/pod`);
    await see("channel-empty", /Tell me what this project does\./);
    assert.equal(
      await page
        .locator(id("channel-empty"))
        .getByText("waiting for my review")
        .count(),
      0,
    );
    await shot("empty");
    assert.deepEqual(await auditPhone(page), []);
    now.apps = hostedApps(["ada"], true, [connector("GitHub", "@ada")]);
    await page.reload();
    await see("suggestion-0", "Show me what is waiting for my review.");
    await shot("github");
    assert.deepEqual(await auditPhone(page), []);
    await tap("suggestion-0");
    await page
      .locator(id("msg-body"))
      .filter({ hasText: "waiting for my review" })
      .waitFor();
    assert.equal(
      await page.locator(id("suggestions")).count(),
      0,
      "the conversation has begun",
    );
    await tap("pane-back");
    await see("suggestion-0", "Show me what is waiting for my review.");
    await shot("home-github");
  } finally {
    // The page holds a connection open, and stopping waits for it.
    await context.close();
    await team.stop();
  }
});
