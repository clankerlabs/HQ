// Adding the release checks: the one entry of an integration's catalog that is this server's own. What the team's projects
// are built on is looked at once a day, and a release worth taking becomes a task on a workspace's board. The looking is an
// app at the tools server like every other one (src/release-check/): a manager adds it from the catalog, connects its
// GitHub account and turns its schedule on, all where that is done for any app. What decides about everything it says is
// src/workspace/release-checks.ts.
import { publicOrigin } from "../auth/settings.ts";
import { askBoardAs, postingIn } from "../board/call.ts";
import type { Env } from "../shared/env.ts";
import CHECK from "../release-check/check.ts?text";
import INDEX from "../release-check/index.ts?text";
import MANIFEST from "../release-check/package.json?text";
import RULES from "../release-check/rules.ts?text";
import SETTINGS from "../release-check/settings.ts?text";
import { randomBytes, sha256 } from "../shared/encoding.ts";
import { gateRepos } from "../shared/gate.ts";
import { WORKSPACE_NAME } from "../shared/names.ts";
import { mintHookSecret, newHookId } from "../workspace/hook-secret.ts";
import { RELEASES_CHANNEL } from "../workspace/release-checks.ts";
import { OWN_KEY } from "./apps.ts";
import {
  type Asked,
  appPath,
  ask,
  audit,
  CHANGE,
  IntegrationError,
  idOf,
  need,
  READ,
} from "./call.ts";

const FILES = {
  "package.json": MANIFEST,
  "index.ts": INDEX,
  "check.ts": CHECK,
  "rules.ts": RULES,
  "settings.ts": SETTINGS,
};
const NAME = "Release checks";

/** Its entry in the catalog of an integration managed from here; null where this server could not make it work. */
export const releaseChecksEntry = (env: Env) =>
  env.GATEWAY_BROKER_SECRET && gateRepos(env).length
    ? {
        id: "release-checks",
        name: NAME,
        description:
          "Makes a task when something your projects use has a release worth taking.",
        way: "sign-in",
      }
    : null;

/** The app's files, with the one host it may write to and a time of day of its own to run at. */
function filesFor(origin: string): { path: string; content: string }[] {
  const [minute = 0, hour = 0] = randomBytes(2);
  const values: Readonly<Record<string, string>> = {
    HQ_HOST: new URL(origin).host,
    CRON: `${minute % 60} ${4 + (hour % 4)} * * *`,
  };
  return Object.entries(FILES).map(([path, content]) => ({
    path,
    content: content.replace(
      /\{\{([A-Z_]+)\}\}/g,
      (_match, name: string) => values[name] ?? "",
    ),
  }));
}

const alreadyOn = () =>
  new IntegrationError(
    409,
    "already_on",
    "this team has the release checks already",
  );

/** Makes the app at the integration, with its key, as the person: the id it has there. `workspace` is whose board gets the tasks. */
export async function addReleaseChecks(
  asked: Asked,
  workspace: unknown,
): Promise<string> {
  const { env, organization, person, server, url } = asked;
  if (!organization.canManage)
    throw new IntegrationError(
      403,
      "manager_only",
      "a manager adds the release checks",
    );
  const board =
    typeof workspace === "string" && WORKSPACE_NAME.test(workspace)
      ? askBoardAs(env, { login: person.login, label: null }, workspace)
      : null;
  if (
    typeof workspace !== "string" ||
    !board ||
    (await postingIn(board, RELEASES_CHANNEL)) !== "allowed"
  ) {
    throw new IntegrationError(
      403,
      "not_allowed",
      `the tasks go to #${RELEASES_CHANNEL} on the board of \`workspace\`, and you may not post there`,
    );
  }

  const { releaseChecks } = env.WORKSPACE.getByName(workspace);
  const previous = await releaseChecks.app();
  if (previous && (await isThere(asked, previous))) throw alreadyOn();

  const id = newHookId(workspace);
  const secret = await mintHookSecret(env, id);
  const origin = publicOrigin(env, url);
  const files = filesFor(origin);
  const app = need(
    asked,
    idOf(
      (
        await ask(asked, "POST", `${organization.path}/apps`, CHANGE, {
          name: NAME,
          files,
        })
      ).id,
    ),
  );
  const path = appPath(organization, app);
  try {
    await ask(asked, "POST", `${path}/deploy`, CHANGE, { files });
    const key = await ask(
      asked,
      "POST",
      `${path}/accounts/app/${OWN_KEY}/connections`,
      CHANGE,
      {},
    );
    await ask(
      asked,
      "POST",
      `${organization.path}/connections/${encodeURIComponent(need(asked, idOf(key.id)))}/submit`,
      CHANGE,
      {
        method: "key",
        fields: { address: `${origin}/hooks/${id}`, key: secret },
      },
    );
    const kept = await releaseChecks.replace(previous, {
      id,
      secret_hash: await sha256(secret),
      integration: server.name,
      app,
      created_by: person.login,
    });
    if (!kept) throw alreadyOn();
  } catch (e) {
    // Half of it is worse than none: the app goes again, and the reason is said.
    await ask(asked, "DELETE", path, CHANGE).catch(() => null);
    throw e;
  }
  audit(server.name, person.login, "release_checks_added", { app });
  return app;
}

async function isThere(asked: Asked, app: string): Promise<boolean> {
  try {
    await ask(asked, "GET", appPath(asked.organization, app), READ);
    return true;
  } catch (e) {
    if (e instanceof IntegrationError && e.code === "not_found") return false;
    throw e;
  }
}
