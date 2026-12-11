import { z } from "zod";
import { GithubLogin, HostnameTemplate } from "./refs.js";
import { OneLine } from "./safe.js";

/**
 * `access` — WHO may hold a container, and how they reach it. One block,
 * two homes:
 *
 *   - the v1 per-repo manifest (`factory.ts`, `access:` at the top level),
 *     kept through its deprecation window;
 *   - the fleet file (`fleet.ts`, `repos[].access`), where it now lives.
 *
 * It moved because the two files have different OWNERS: a repo's `devcontainer.json` is the REPO's, the fleet
 * file is the HOST OWNER's, and "who may hold a container on this host" is
 * the host owner's decision — a repo cannot grant itself a host. The schema
 * is defined once here so both files refuse exactly the same shapes.
 */

/**
 * A Tailscale policy group as a host spec names it (`access.tailscale.group`): the group whose members are one
 * team's people. The policy names tailnet users and groups, not GitHub logins, so who is IN the group is the
 * tailnet admin's identity-provider mapping; the host spec only says which group is the team's.
 */
export const TailnetGroup = z
  .string()
  .regex(
    /^group:[a-z0-9-]+$/,
    "a Tailscale policy group such as `group:acme-devs` (`group:`, then lowercase letters, digits and dashes)",
  )
  .describe(
    "The tailnet policy group that holds this team's people, for example `group:acme-devs`. With several teams on one tailnet, `orchestrator setup tailnet-policy` lets this group reach this team's pods and no other team's. Who is in the group is set in your tailnet's identity-provider mapping: a policy names tailnet users and groups, not GitHub logins.",
  );

const AccessGithub = z
  .object({
    org: GithubLogin.optional().describe(
      'Only members of this org may provision (checked with the host\'s GitHub App, which needs Organization "Members: read" and an installation on the org).',
    ),
    users: z
      .array(GithubLogin)
      .min(1)
      .optional()
      .describe("An explicit allow-list; needs no PAT."),
  })
  .strict()
  .refine((g) => g.org !== undefined || g.users !== undefined, {
    message:
      "`access.github` needs `org` or `users` — an empty block would authorise everyone the repo's workflow_dispatch does",
  });

const AccessSsh = z
  .object({
    keySource: z
      .enum(["github-keys", "sshid", "list"])
      .default("github-keys")
      .describe(
        "`github-keys`: https://github.com/<login>.keys (default). `sshid`: sshid.io passkeys (opt-in). `list`: static keys under `users`.",
      ),
    users: z
      .record(
        GithubLogin,
        z
          .object({
            sshid: z
              .string()
              .regex(
                /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/,
                "an sshid.io user name (letters, digits and `. _ -`)",
              )
              .optional()
              .describe("sshid.io username override (default: the login)."),
            keys: z
              .array(OneLine.min(1))
              .optional()
              .describe("Static authorized keys (for `list`)."),
          })
          .strict(),
      )
      .optional(),
  })
  .strict()
  .superRefine((s, ctx) => {
    if (s.keySource === "list") {
      const anyKeys = Object.values(s.users ?? {}).some((u) => u.keys?.length);
      if (!anyKeys)
        ctx.addIssue({
          code: "custom",
          path: ["users"],
          message:
            "`keySource: list` needs at least one `users.<login>.keys` entry",
        });
    }
  });

export const AccessSchema = z
  .object({
    github: AccessGithub.optional(),
    ssh: AccessSsh.default({ keySource: "github-keys" }),
    tailscale: z
      .object({
        hostname: HostnameTemplate.describe(
          "Tailscale device name template, e.g. `dev-{user}`. Matched EXACTLY on purge.",
        ),
      })
      .strict()
      .optional(),
  })
  .strict();

export type Access = z.output<typeof AccessSchema>;
