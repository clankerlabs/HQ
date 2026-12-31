// Whom this server knows, and the last answer about each: is this person still admitted, is this person in this team, is
// this person in that peer's team. Three tables, one lifecycle (src/auth/admission-lifecycle.ts), and one write that
// moves a row (`#record`): it names what was found out and the answer it was found out from.
import { transition } from "@clankerlabs/common/core/lifecycle";
import { rows, type Row } from "../shared/sql.ts";
import {
  admissionLifecycle,
  type AdmissionColumns,
  type AdmissionEvent,
  admissionState,
} from "./admission-lifecycle.ts";
import { githubSettings } from "./settings.ts";
import { Store } from "./store.ts";

export type { AdmissionColumns } from "./admission-lifecycle.ts";

/** The admission columns of a table a query joins as `alias`. */
export const admissionColumns = (alias: string): string =>
  [
    "access_ok",
    "access_checked_at",
    "access_unknown_since",
    "access_retry_after",
    "access_unknown_n",
  ]
    .map((c) => `${alias}.${c}`)
    .join(", ");

export type PersonRow = AdmissionColumns & {
  github_id: number;
  login: string;
  first_seen: number;
  last_seen: number;
  access_detail: string | null;
  person_guest: number;
};

export type AnswerRow = AdmissionColumns & { access_detail: string | null };

/** What was found out about a person: a recheck's answer, or that nobody could say for too long. */
export interface Finding {
  readonly event: Extract<
    AdmissionEvent,
    "recheck_ok" | "recheck_refused" | "recheck_unanswered" | "expire"
  >;
  readonly detail?: string | null;
  /** When the answer it was found out from was given. */
  readonly checked_at: number | null;
}

/** The row afterwards, and whether it lets the person in; `row` is null when there is none. */
export interface Recorded {
  readonly row: AnswerRow | null;
  readonly admitted: boolean;
}

/** Whether the one asked said yes, and what it said. */
export interface Answer {
  readonly ok: boolean;
  readonly detail: string | null;
}

/** One row of one of the three tables. */
interface Subject {
  readonly table: "people" | "team_access" | "peer_access";
  readonly key: Readonly<Record<string, string | number>>;
}

const team = (login: string, name: string): Subject => ({
  table: "team_access",
  key: { login, team: name },
});
const peerTeam = (peer: string, name: string, login: string): Subject => ({
  table: "peer_access",
  key: { peer, team: name, login },
});

export class PeopleStore extends Store {
  /** A person by account number (the broker's subject, a pod cookie), or null. */
  byId(githubId: number): PersonRow | null {
    return this.#person("github_id = ?", githubId);
  }

  /** A person by login (a hook names its maker), or null. */
  byLogin(login: string): PersonRow | null {
    return this.#person(
      "login = ? ORDER BY last_seen DESC LIMIT 1",
      login.toLowerCase(),
    );
  }

  #person(where: string, value: string | number): PersonRow | null {
    return (
      rows<PersonRow>(
        this.sql,
        `SELECT github_id, login, first_seen, last_seen, access_detail, guest AS person_guest, ${admissionColumns("people")} FROM people WHERE ${where}`,
        value,
      )[0] ?? null
    );
  }

  recordPerson(githubId: number, finding: Finding): Recorded {
    return this.#record(
      { table: "people", key: { github_id: githubId } },
      finding,
    );
  }

  /** The last answer about a person and a GitHub team, or null before the first. */
  teamAnswer(login: string, name: string): AnswerRow | null {
    return this.#read(team(login, name));
  }

  /** The first answer about a person and a team; every later one is recorded as a finding. */
  firstTeamAnswer(login: string, name: string, answer: Answer): void {
    this.#first(team(login, name), answer);
  }

  recordTeam(login: string, name: string, finding: Finding): Recorded {
    return this.#record(team(login, name), finding);
  }

  /** The last answer of a peer about a person and one of its teams, or null before the first. */
  peerAnswer(peer: string, name: string, login: string): AnswerRow | null {
    return this.#read(peerTeam(peer, name, login));
  }

  firstPeerAnswer(
    peer: string,
    name: string,
    login: string,
    answer: Answer,
  ): void {
    this.#first(peerTeam(peer, name, login), answer);
  }

  recordPeer(
    peer: string,
    name: string,
    login: string,
    finding: Finding,
  ): Recorded {
    return this.#record(peerTeam(peer, name, login), finding);
  }

  /** The person wrote to one of their own agents on a board, now. */
  noteAsked(login: string): void {
    rows(
      this.sql,
      "INSERT INTO asked (login, at) VALUES (?, ?) ON CONFLICT (login) DO UPDATE SET at = excluded.at",
      login.toLowerCase(),
      Date.now(),
    );
  }

  /** How many seconds ago they last did, or null when they never have. */
  askedSecondsAgo(login: string): number | null {
    const [last] = rows<{ at: number }>(
      this.sql,
      "SELECT at FROM asked WHERE login = ?",
      login.toLowerCase(),
    );
    return last ? Math.max(0, Math.floor((Date.now() - last.at) / 1000)) : null;
  }

  #read({ table, key }: Subject): AnswerRow | null {
    const names = Object.keys(key);
    return (
      rows<AnswerRow>(
        this.sql,
        `SELECT access_detail, ${admissionColumns(table)} FROM ${table} WHERE ${names.map((n) => `${n} = ?`).join(" AND ")}`,
        ...Object.values(key),
      )[0] ?? null
    );
  }

  #first({ table, key }: Subject, answer: Answer): void {
    const names = Object.keys(key);
    rows(
      this.sql,
      `INSERT OR REPLACE INTO ${table} (${names.join(", ")}, access_ok, access_detail, access_checked_at) VALUES (${names.map(() => "?").join(", ")}, ?, ?, ?)`,
      ...Object.values(key),
      answer.ok ? 1 : 0,
      answer.detail,
      Date.now(),
    );
  }

  #record(subject: Subject, finding: Finding): Recorded {
    const answer = (found: AnswerRow | null): Recorded => ({
      row: found,
      admitted: found !== null && found.access_ok !== 0,
    });
    const before = this.#read(subject);
    // Another request moved the row first: what it says now is the answer.
    if (!before || (before.access_checked_at ?? null) !== finding.checked_at)
      return answer(before);
    const now = Date.now();
    const github = githubSettings(this.host.env);
    const { state, guards } = admissionState(before, now, {
      recheckMs: github.recheckMs,
      ceilingMs: github.unknownMs,
    });
    if (!transition(admissionLifecycle, state, finding.event, guards).ok)
      return answer(before);
    this.#write(
      subject,
      after(before, finding, {
        now,
        refused: state === "refused",
        recheckMs: github.recheckMs,
      }),
    );
    return answer(this.#read(subject));
  }

  #write({ table, key }: Subject, to: Row): void {
    const set = Object.keys(to).map((n) => `${n} = ?`);
    const where = Object.keys(key).map((n) => `${n} = ?`);
    rows(
      this.sql,
      `UPDATE ${table} SET ${set.join(", ")} WHERE ${where.join(" AND ")}`,
      ...Object.values(to),
      ...Object.values(key),
    );
  }

  // Nothing here expires.
  override nextDue(): null {
    return null;
  }
  override sweep(): void {}
}

/** What a finding makes of a row. */
function after(
  before: AnswerRow,
  finding: Finding,
  {
    now,
    refused,
    recheckMs,
  }: { now: number; refused: boolean; recheckMs: number },
): Row {
  const answered = {
    access_checked_at: now,
    access_unknown_since: null,
    access_retry_after: null,
    access_unknown_n: 0,
  };
  switch (finding.event) {
    case "recheck_ok":
      return {
        ...answered,
        access_ok: 1,
        access_detail: finding.detail ?? null,
      };
    case "recheck_refused":
      return {
        ...answered,
        access_ok: 0,
        access_detail: finding.detail ?? null,
      };
    case "expire":
      return {
        ...answered,
        access_ok: 0,
        access_detail:
          "GitHub could not be asked for too long to confirm this person",
      };
    case "recheck_unanswered": {
      // The last answer stands (a refused person stays refused); the question is asked again only after a backoff.
      const n = (before.access_unknown_n ?? 0) + 1;
      return {
        access_unknown_since: refused
          ? null
          : (before.access_unknown_since ?? now),
        access_retry_after: now + Math.min(recheckMs, 15_000 * 2 ** (n - 1)),
        access_unknown_n: n,
      };
    }
  }
}
