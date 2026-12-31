// "Release checks": an automation HQ offers a team, which a manager adds like any other (src/integrations/release-checks.ts puts these
// files at the team's tools server, and hands it the one address it may write to).
//
// Started by hand or by its schedule, it reads what the team's projects are built on, looks for releases that fix a
// security problem or add something, and hands them to HQ, which decides what becomes a task. It keeps nothing, changes
// nothing at GitHub, and what it can do on the board is one channel's tasks.
//
// ITS TWO ACCOUNTS are the app's own, since nobody is there when it runs: a GitHub account a manager signs in with,
// and HQ's key, which HQ fills in itself. Neither reaches this code: it holds a stand-in that the tools server
// replaces on the way to the one host each is for.

import {
  type MutationContext,
  type WorkflowContext,
  appCron,
  defineApp,
  defineProvider,
  mutation,
  oauth2,
  object,
  plain,
  router,
  secrets,
  string,
  workflow,
} from "apps";
import { check } from "./check.ts";
import { LEAVE_OUT, LOOK_AT } from "./settings.ts";

const github = defineProvider({
  name: "GitHub",
  hosts: ["api.github.com"],
  auth: {
    oauth: oauth2({
      authorizationUrl: "https://github.com/login/oauth/authorize",
      tokenUrl: "https://github.com/login/oauth/access_token",
      scopes: ["repo"],
    }),
  },
});

const hq = defineProvider({
  name: "HQ",
  hosts: ["{{HQ_HOST}}"],
  auth: {
    key: secrets({
      label: "Key",
      fields: object({
        address: plain(string()),
        key: string({ minLength: 1 }),
      }),
    }),
  },
});

const requirements = { app: { accounts: { github, hq } } };

const NAME = "Release checks";
const DESCRIPTION =
  "Looks for new releases of what your projects are built on, and makes a task for each one worth taking.";

const releaseChecks = workflow(
  { description: DESCRIPTION, input: object({}) },
  async (ctx: WorkflowContext<typeof requirements, "app">) => {
    const { problems, ...done } = await ctx.step.do(
      "look",
      { retries: { limit: 1, delay: "1 minute" }, timeout: "10 minutes" },
      async (step) => {
        const { github: gh, hq: home } = step.app.accounts;
        return check({
          fetch: (url: string, init?: RequestInit) => step.fetch(url, init),
          token: gh.fields.access_token,
          hq: `${home.fields.address}/${home.fields.key}`,
          lookAt: LOOK_AT,
          leaveOut: LEAVE_OUT,
        });
      },
    );
    // Everything else was looked at: what could not be is how the run ended.
    if (problems.length) throw new Error(problems.join(". "));
    return done;
  },
);

const makeTasksForReleases = mutation(
  { description: DESCRIPTION, input: object({}) },
  async (ctx: MutationContext<typeof requirements, "app">) => {
    await ctx.workflows.start({ workflow: NAME, input: {} });
    return null;
  },
);

export default defineApp(requirements, {
  tools: router({ makeTasksForReleases }),
  workflows: { [NAME]: releaseChecks },
  schedules: {
    makeTasksForReleases: appCron(
      { expression: "{{CRON}}", timezone: "UTC" },
      makeTasksForReleases,
      {},
    ),
  },
});
