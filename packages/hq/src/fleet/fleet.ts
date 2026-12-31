// The HQ this command is about, as the engine reads it (`fleet list --json`, version 1 of its report).
import path from "node:path";
import { isObject } from "../../../coordinator/src/client/wire.ts";
import type {
  FleetList,
  FleetListRow,
} from "../../../orchestrator/src/schema/fleet-list.ts";
import { locateHq, type Located } from "../launch/locate.ts";
import { capture, engineBin, reasonOf, type Env } from "../launch/programs.ts";
import { firstLine, inHq, parseJson } from "../shared/text.ts";

export type Fleet = FleetList;
export type Repository = FleetListRow;

/** What is found where the command runs. Only `none` means that there is no HQ. */
export type Here =
  | { kind: "found"; fleet: Fleet }
  /** No engine to read it with, or its packages are not installed. `root`: the HQ on the disk, if there is one. */
  | { kind: "no-engine"; root: string | null; note: string }
  /** There is a fleet file, and the engine refuses it. */
  | { kind: "unreadable"; root: string; note: string }
  /** More than one HQ could be meant. */
  | { kind: "several"; folders: readonly string[]; note: string }
  | { kind: "none"; note: string };

/** The one thing to do next, and why. */
export interface Gap {
  id: string;
  repo: string | null;
  why: string;
  command: string;
}

/** The repository folder that holds the HQ's `.hq/` folder. */
export const hqFolder = (fleet: Fleet) => path.dirname(fleet.hq.root);

/** The entries a session works with. */
export const enabled = (fleet: Fleet) =>
  fleet.repos.filter((r) => r.kind !== "disabled");

/** Whether the engine died because a package it needs is not installed (Node's own words for it). */
const missesPackages = (text: string) =>
  /MODULE_NOT_FOUND|Cannot find (?:module|package) /.test(text);

function parseFleet(text: string): Fleet | null {
  const report = parseJson(text);
  return isObject(report) && report.version === 1 && isObject(report.hq)
    ? (report as unknown as Fleet)
    : null;
}

/** The HQ from here: read from its own folder when the session is above it or in a repository beside it. */
export function readHere(env: Env, at: Located = locateHq()): Here {
  const bin = engineBin(env);
  if (!bin)
    return { kind: "no-engine", root: null, note: "the engine is not here" };
  if (at.several.length)
    return {
      kind: "several",
      folders: at.several,
      note: `more than one HQ here: ${at.several.join(", ")}`,
    };
  const r = capture(
    bin,
    ["fleet", "list", "--json"],
    env,
    at.root !== null && at.where !== "here" ? at.root : undefined,
  );
  const fleet = r.code === 0 ? parseFleet(r.out) : null;
  if (fleet) return { kind: "found", fleet };
  if (missesPackages(r.err))
    return {
      kind: "no-engine",
      root: at.root,
      note: `${at.root ? `there is one at ${at.root}, and its` : "this hq's"} packages are not installed`,
    };
  if (at.root)
    return {
      kind: "unreadable",
      root: at.root,
      note: `the one at ${at.root} cannot be read: ${reasonOf(r, "fleet list")}`,
    };
  return {
    kind: "none",
    note: firstLine(r.err || r.out) || "no HQ found here",
  };
}

export const gap = (
  id: string,
  repo: string | null,
  why: string,
  command: string,
): Gap => ({ id, repo, why, command });

/** Where there is an HQ and it cannot be used yet: that, as the one gap, so nobody is sent to make another. */
export function blockedBy(here: Here): Gap | null {
  switch (here.kind) {
    case "no-engine":
      return here.root
        ? gap(
            "no-engine",
            null,
            `the HQ at ${here.root} is here, and its packages are not installed`,
            inHq(here.root, "node packages/hq/bin/hq.mjs ready"),
          )
        : gap(
            "no-engine",
            null,
            "the engine is not here: this folder's dependencies are not installed",
            "pnpm install (in the HQ folder)",
          );
    case "unreadable":
      return gap(
        "unreadable",
        null,
        `the HQ is here, and its fleet file is refused: ${here.note}`,
        `${inHq(here.root, "pnpm hq fleet list")}   (says what is wrong with it)`,
      );
    case "several":
      return gap(
        "several",
        null,
        `more than one HQ is below this folder: ${here.folders.join(", ")}`,
        "cd to the one you mean, then hq ready",
      );
    case "found":
    case "none":
      return null;
  }
}

/** The HQ in one line. */
export const hqLine = ({ hq, layout, repos }: Fleet) =>
  `hq: ${hq.repository ?? "(no repository)"} at ${hq.root}, ${repos.length} repositories, checkouts under ${layout.root}`;
