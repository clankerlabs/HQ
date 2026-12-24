import { z } from "zod";
import { SkillFilterSchema } from "./fleet.js";

/**
 * What `orchestrator fleet list --json` prints: the one contract a tool outside the engine
 * (an editor, a workspace template, a repository's script, an agent harness) reads
 * instead of guessing where the checkouts are. `version` is `1`; a field is added, never
 * renamed or retyped, inside a version. Generated as `schemas/factory-fleet-list.v1.json`.
 */

const LAYOUT_SOURCES = [
  "flag",
  "env",
  "local-file",
  "fleet-file",
  "default",
] as const;

const FleetListRowSchema = z
  .object({
    /** The entry's member name: its folder name, and what `--repos` takes. */
    name: z.string(),
    /** `owner/name`. */
    slug: z.string(),
    /** `https://github.com/owner/name`. */
    url: z.string(),
    /** As written in the fleet file. */
    ref: z.string(),
    /** A container member, a workspace clone, or an entry with `enabled: false`. */
    kind: z.enum(["container", "workspace", "disabled"]),
    /** The checkout, relative to the HQ's folder: `.` for the HQ's own entry. */
    path: z.string(),
    /** The same place, absolute. */
    dir: z.string(),
    /** This entry IS the HQ. */
    hq: z.boolean(),
    /** The directory exists and is a git checkout. */
    present: z.boolean(),
    /** Which of `AGENTS.md` and `CLAUDE.md` the checkout carries. */
    rules: z.array(z.string()),
    /** The worker `fleet run` starts there; `null` without an `agents:` block. */
    agent: z.string().nullable(),
    /** Which of its skills the HQ links (`repos[].skills`); absent when the entry does not say, which is all of them. */
    skills: SkillFilterSchema.optional(),
    /**
     * The env file its dev-container file names (`customizations.orchestrator.env.file`) and what a sandbox does
     * about its secrets: `secrets` are read from the environment by name, `minted` are made once by the setup
     * script, and `swapped` are credentials for another host, held as a token in the file while the platform's
     * proxy holds the value (a network secret per host, with the header it goes in). `null` when the checkout has
     * no dev-container file that reads.
     */
    env: z
      .object({
        file: z.string(),
        secrets: z.array(z.string()),
        minted: z.array(z.string()),
        swapped: z.array(
          z
            .object({
              name: z.string(),
              hosts: z.array(z.string()),
              headers: z.array(z.string()),
            })
            .strict(),
        ),
      })
      .strict()
      .nullable(),
  })
  .strict();

export const FleetListSchema = z
  .object({
    version: z.literal(1),
    hq: z
      .object({
        /** `owner/name` of the HQ, from its `origin` remote; `null` without one. */
        repository: z.string().nullable(),
        /** The slug of the fleet entry that is the HQ; `null` when the fleet does not list it. */
        entry: z.string().nullable(),
        /** The folder that holds the fleet file, absolute. */
        root: z.string(),
      })
      .strict(),
    layout: z
      .object({
        /** The folder that holds the checkouts, absolute. */
        root: z.string(),
        /** The root as its source wrote it. */
        rootValue: z.string(),
        /** Which place decided the root. */
        source: z.enum(LAYOUT_SOURCES),
        /** The folders an agent started in the HQ may read besides it, relative to the HQ with a trailing slash. */
        readable: z.array(z.string()),
      })
      .strict(),
    /** The `agents:` block's names; `null` when the file has none. */
    agents: z
      .object({
        default: z.string(),
        workers: z.array(z.string()),
        rules: z.string(),
      })
      .strict()
      .nullable(),
    /** Who the file admits to a pod: GitHub organisations by name, and the logins it lists. */
    team: z
      .object({ orgs: z.array(z.string()), users: z.array(z.string()) })
      .strict(),
    repos: z.array(FleetListRowSchema),
    /** `discover` rules the file carries: their repositories are not listed here (listing them needs GitHub). */
    discover: z.number().int().min(0),
  })
  .strict();

export type FleetListRow = z.output<typeof FleetListRowSchema>;
export type FleetList = z.output<typeof FleetListSchema>;
