import { createHash } from "node:crypto";
import { urnLogicalName } from "../host/engine.js";
import type { DiffEvent } from "./driver.js";

/**
 * A short, stable name for a reviewed plan, so `infra deploy --approve <digest>`
 * applies what `infra diff` showed and nothing else.
 *
 * It covers the NAMES and KINDS of the steps: the format tag, the stage, the
 * app, then each step in order as its op, its type, the resource's logical
 * name and the sorted names of the properties that differ. It never holds a
 * property value, a secret, the account of a URN or a token, and it leaves the
 * commit out (it varies from one environment to the next). Every field is
 * length-prefixed, so no choice of names can make two plans encode alike.
 */
const FORMAT = "plan-digest/1";

/** How many hex characters are shown. */
const SHOWN = 16;

const field = (s: string): string => `${s.length}:${s}`;

export function planDigest(
  events: readonly DiffEvent[],
  who: { stage: string; app: string },
): string {
  const parts = [field(FORMAT), field(who.stage), field(who.app)];
  parts.push(field(String(events.length)));
  for (const e of events) {
    const diffs = [...(e.diffs ?? [])].sort();
    parts.push(
      field(e.op),
      field(e.type),
      field(urnLogicalName(e.urn)),
      field(String(diffs.length)),
      ...diffs.map(field),
    );
  }
  return createHash("sha256")
    .update(parts.join(""), "utf8")
    .digest("hex")
    .slice(0, SHOWN);
}

/** One step as a person reads it: `op type name`. */
export function planStepLine(e: DiffEvent): string {
  return `${e.op} ${e.type} ${urnLogicalName(e.urn)}`;
}
