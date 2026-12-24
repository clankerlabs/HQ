import * as fs from "node:fs";
import * as path from "node:path";
import * as yaml from "yaml";
import { unifiedDiff } from "../repo-new.js";
import { memberName, type Fleet } from "../schema/fleet.js";
import { GITHUB_LOGIN_PATTERN } from "../schema/refs.js";
import {
  emit,
  flagString,
  UsageError,
  type VerbContext,
  type VerbHandler,
} from "../verb-io.js";
import { FLEET_FILE, resolveFleetFile } from "./fleet-file.js";
import { parseFleetText } from "./read.js";

/**
 * `team list`, `team add <login>`, `team remove <login>`: who may hold a pod, as the fleet file says it
 * (`repos[].access.github`, and the same block of a `discover` rule). An entry admits a GitHub
 * organisation (nothing to edit: its members are the team) or a list of logins, and `add` and `remove`
 * edit those lists and nothing else: every other byte of the file stays as it was, and the result is
 * read back before it is written. Bare, both show the diff; `--write` writes it. They touch one file
 * and no host: the pods follow on the next `hq fleet sync`.
 */

interface Edit {
  from: number;
  to: number;
  text: string;
}

interface UserList {
  /** The entry it belongs to, in words. */
  where: string;
  users: string[];
  seq: yaml.YAMLSeq;
}

/** Every `access.github.users` list of the file, once each (an alias points at a list that is already here). */
function userLists(doc: yaml.Document): UserList[] {
  const out: UserList[] = [];
  const value = (n: unknown): unknown => (yaml.isAlias(n) ? n.resolve(doc) : n);
  const child = (n: unknown, key: string): unknown => {
    const map = value(n);
    return yaml.isMap(map) ? value(map.get(key, true)) : undefined;
  };
  for (const key of ["repos", "discover"]) {
    const entries = doc.get(key, true);
    if (!yaml.isSeq(entries)) continue;
    entries.items.forEach((item, i) => {
      const seq = child(child(child(item, "access"), "github"), "users");
      if (!yaml.isSeq(seq) || out.some((l) => l.seq === seq)) return;
      const url = child(item, "url");
      out.push({
        where:
          yaml.isScalar(url) && typeof url.value === "string"
            ? memberName(url.value)
            : `${key}[${i}]`,
        users: seq.items.map((u) => String(yaml.isScalar(u) ? u.value : u)),
        seq,
      });
    });
  }
  return out;
}

const rangeOf = (n: unknown): [number, number] | undefined => {
  const r = yaml.isNode(n) ? n.range : undefined;
  return r ? [r[0], r[1]] : undefined;
};

const lineStart = (text: string, at: number): number =>
  text.lastIndexOf("\n", at - 1) + 1;

function addTo(
  text: string,
  seq: yaml.YAMLSeq,
  login: string,
): Edit | undefined {
  const last = rangeOf(seq.items.at(-1));
  if (!last) return undefined;
  if (seq.flow) return { from: last[1], to: last[1], text: `, ${login}` };
  const lead = text.slice(lineStart(text, last[0]), last[0]);
  if (!/^\s*-\s+$/.test(lead)) return undefined;
  const eol = text.indexOf("\n", last[1]);
  const at = eol === -1 ? text.length : eol;
  return { from: at, to: at, text: `\n${lead}${login}` };
}

function removeFrom(
  text: string,
  seq: yaml.YAMLSeq,
  index: number,
): Edit | undefined {
  const it = rangeOf(seq.items[index]);
  if (!it) return undefined;
  if (seq.flow) {
    const before = rangeOf(seq.items[index - 1]);
    const after = rangeOf(seq.items[index + 1]);
    if (before) return { from: before[1], to: it[1], text: "" };
    if (after) return { from: it[0], to: after[0], text: "" };
    return undefined;
  }
  const from = lineStart(text, it[0]);
  if (!/^\s*-\s+$/.test(text.slice(from, it[0]))) return undefined;
  const eol = text.indexOf("\n", it[1]);
  return { from, to: eol === -1 ? text.length : eol + 1, text: "" };
}

const same = (a: string, b: string): boolean =>
  a.toLowerCase() === b.toLowerCase();

/** The fleet text with `login` on (or off) every list of logins; `errors` where an edit cannot do it. */
export function editTeam(
  text: string,
  login: string,
  action: "add" | "remove",
): { text: string; changed: string[]; errors: string[] } {
  const edits: Edit[] = [];
  const changed: string[] = [];
  const errors: string[] = [];
  for (const list of userLists(yaml.parseDocument(text))) {
    const at = list.users.findIndex((u) => same(u, login));
    if (action === "add" ? at !== -1 : at === -1) continue;
    if (action === "remove" && list.users.length === 1) {
      errors.push(
        `${login} is the only person ${list.where} admits: add someone else first, or take the entry out of the file`,
      );
      continue;
    }
    const edit =
      action === "add"
        ? addTo(text, list.seq, login)
        : removeFrom(text, list.seq, at);
    if (!edit) {
      errors.push(
        `the list of ${list.where} is written in a way this cannot edit: change it by hand`,
      );
      continue;
    }
    edits.push(edit);
    changed.push(list.where);
  }
  if (errors.length > 0) return { text, changed: [], errors };
  let out = text;
  for (const e of edits.sort((a, b) => b.from - a.from))
    out = out.slice(0, e.from) + e.text + out.slice(e.to);
  return { text: out, changed, errors };
}

/** Who the fleet admits: the organisations by name, and the logins it lists. */
export function teamOf(fleet: Fleet): { orgs: string[]; users: string[] } {
  const orgs: string[] = [];
  const users: string[] = [];
  const add = (to: string[], name: string): void => {
    if (!to.some((x) => same(x, name))) to.push(name);
  };
  for (const { access } of [...fleet.repos, ...(fleet.discover ?? [])]) {
    if (access?.github?.org) add(orgs, access.github.org);
    for (const u of access?.github?.users ?? []) add(users, u);
  }
  return { orgs, users };
}

/** The host's id and its gateway's name, from the spec file the fleet names: read as a file, never resolved. */
function hostFacts(
  fleet: Fleet,
  fleetPath: string,
): { id?: string; gateway?: string } {
  if (typeof fleet.host !== "string" || !fleet.host.startsWith("./")) return {};
  try {
    const spec = yaml.parse(
      fs.readFileSync(
        path.resolve(path.dirname(fleetPath), fleet.host),
        "utf8",
      ),
    ) as { id?: string; gateway?: { host?: string } };
    return {
      ...(spec.id ? { id: spec.id } : {}),
      ...(spec.gateway?.host ? { gateway: spec.gateway.host } : {}),
    };
  } catch {
    return {};
  }
}

interface TeamReport {
  ok: boolean;
  status: "listed" | "dry-run" | "written" | "unchanged" | "refused";
  orgs: string[];
  users: string[];
  /** The entries whose list changed. */
  changed: string[];
  diff?: string;
  notes: string[];
  errors: string[];
  next: string;
}

function afterAdd(
  login: string,
  fleet: Fleet,
  fleetPath: string,
  changed: boolean,
): string {
  if (fleet.host === undefined && fleet.hosts === undefined)
    return "this HQ has no server yet, so there is nowhere for a pod: hq setup host";
  const { id, gateway } = hostFacts(fleet, fleetPath);
  const send = gateway
    ? `, then send ${login} the address to sign in at with GitHub: https://${gateway}`
    : "";
  return `${changed ? "commit the file and " : ""}make the pod: hq container provision --host ${id ?? "<id>"} --user ${login}${send}`;
}

/** What `team add` and `team remove` find and do, over a fleet file that reads. */
function change(
  action: "add" | "remove",
  login: string,
  at: { fleet: Fleet; file: string; text: string; write: boolean },
): TeamReport {
  const { fleet, file, text } = at;
  const team = teamOf(fleet);
  const notes: string[] = [];
  const orgs = team.orgs.join(", ");
  if (orgs !== "")
    notes.push(
      action === "add"
        ? `the members of the GitHub organisation ${orgs} are admitted already: for one of them, nothing has to change here`
        : `the members of the GitHub organisation ${orgs} are admitted by it: take ${login} out of the organisation as well`,
    );
  if (action === "add" && hostFacts(fleet, file).gateway)
    notes.push(
      `to sign in, ${login} also needs push access to one of the repositories on GitHub`,
    );
  const base = { ok: true, ...team, changed: [], notes, errors: [] };

  const edit = editTeam(text, login, action);
  // Never write a file the engine would then refuse.
  const after =
    edit.changed.length > 0 ? parseFleetText(edit.text, file) : undefined;
  const errors = [...edit.errors, ...(after?.errors ?? [])];
  if (errors.length > 0)
    return {
      ...base,
      ok: false,
      status: "refused",
      errors,
      next: `change \`access\` in ${file} by hand`,
    };
  if (!after?.fleet) {
    if (team.users.length > 0)
      notes.push(
        action === "add"
          ? `${login} is on every list already`
          : `${login} is on no list`,
      );
    return {
      ...base,
      status: "unchanged",
      next:
        action === "add"
          ? afterAdd(login, fleet, file, false)
          : "nothing to do",
    };
  }
  if (action === "remove")
    notes.push(
      {
        close: `the next hq fleet sync stops ${login}'s pod and keeps its data; hq container purge removes it`,
        report: `the next hq fleet sync only reports ${login}'s pod (sync.offboard: report); hq container teardown stops it`,
        teardown: `the next hq fleet sync stops ${login}'s pod, and removes it after the days sync.offboardAfterDays says`,
      }[fleet.sync?.offboard ?? "close"],
    );
  if (at.write) {
    const tmp = `${path.resolve(file)}.team.tmp`;
    fs.writeFileSync(tmp, edit.text);
    fs.renameSync(tmp, path.resolve(file));
  }
  return {
    ...base,
    ...teamOf(after.fleet),
    status: at.write ? "written" : "dry-run",
    changed: edit.changed,
    diff: unifiedDiff(file, text, edit.text),
    next: !at.write
      ? "nothing was written yet; run it again with --write"
      : action === "add"
        ? afterAdd(login, fleet, file, true)
        : "commit the file; the next hq fleet sync follows it",
  };
}

function teamVerb(action: "list" | "add" | "remove"): VerbHandler {
  return async (ctx: VerbContext) => {
    const { flags, io } = ctx;
    if (ctx.args.length !== (action === "list" ? 0 : 1))
      throw new UsageError(
        action === "list"
          ? "team list takes no words"
          : `team ${action} takes one GitHub login: hq team ${action} <login>`,
      );
    const login = ctx.args[0]?.replace(/^@/, "") ?? "";
    if (action !== "list" && !GITHUB_LOGIN_PATTERN.test(login))
      throw new UsageError(`\`${login}\` is not a GitHub login`);
    const file = resolveFleetFile(flagString(flags, "fleet"));
    if (!fs.existsSync(file)) {
      io.err(
        `error: there is no ${FLEET_FILE} here: a team is the people of an HQ, and hq setup fleet makes one`,
      );
      return 2;
    }
    const text = fs.readFileSync(file, "utf8");
    const { fleet, errors } = parseFleetText(text, file);
    if (!fleet) {
      for (const e of errors) io.err(`error: ${e}`);
      return 1;
    }
    let report: TeamReport;
    if (action === "list") {
      const team = teamOf(fleet);
      report = {
        ok: true,
        status: "listed",
        ...team,
        changed: [],
        notes: [],
        errors: [],
        next:
          team.users.length === 0 && team.orgs.length > 0
            ? `to add someone, invite them to the GitHub organisation ${team.orgs.join(", ")}`
            : "to add someone: hq team add <login>",
      };
    } else
      report = change(action, login, {
        fleet,
        file,
        text,
        write: flags.write === true,
      });
    emit(io, flags.json === true, report, renderTeam);
    return report.ok ? 0 : 1;
  };
}

function renderTeam(r: TeamReport): string {
  return [
    ...(r.status === "listed"
      ? [
          ...r.orgs.map((o) => `the members of the GitHub organisation ${o}`),
          ...r.users,
        ]
      : []),
    ...(r.diff ? [r.diff] : []),
    ...r.notes.map((n) => `note: ${n}`),
    ...r.errors.map((e) => `error: ${e}`),
    `next: ${r.next}`,
  ].join("\n");
}

export const teamListVerb = teamVerb("list");
export const teamAddVerb = teamVerb("add");
export const teamRemoveVerb = teamVerb("remove");
