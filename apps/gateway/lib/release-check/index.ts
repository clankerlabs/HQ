// "Release checks": what HQ adds to the team's tools server when a manager turns the checks on
// (src/release-checks.js puts these files there, and hands it the one address it may write to).
//
// Once a day it reads what the team's projects are built on, looks for releases that fix a security problem or add
// something, and hands what it found to HQ, which decides what becomes a task. It keeps nothing, changes nothing at
// GitHub, and what it can do on the board is one channel's tasks.
//
// ITS TWO ACCOUNTS are the app's own, since nobody is there when it runs: a GitHub account a manager signs in with,
// and HQ's key, which HQ fills in itself. Neither reaches this code: it holds a stand-in that the tools server
// replaces on the way to the one host each is for.

import { type MutationContext, appCron, defineApp, defineProvider, mutation, oauth2, object, plain, router, secrets, string } from "apps";
import { check } from "./check.ts";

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
  auth: { key: secrets({ label: "Key", fields: object({ address: plain(string()), key: string({ minLength: 1 }) }) }) },
});

const requirements = { app: { accounts: { github, hq } } };

const checkReleases = mutation({ description: "Look for new releases of what the team's projects are built on, and suggest the ones worth taking as tasks.", input: object({}) }, async (ctx: MutationContext<typeof requirements, "app">) => {
  const { github: gh, hq: home } = ctx.app.accounts;
  return check({ fetch: (url: string, init?: RequestInit) => ctx.fetch(url, init), token: gh.fields.access_token, hq: `${home.fields.address}/${home.fields.key}` });
});

export default defineApp(requirements, {
  tools: router({ checkReleases }),
  schedules: { daily: appCron({ expression: "{{CRON}}", timezone: "UTC" }, checkReleases, {}) },
});
