// Is this person STILL let in: by every gate, by a GitHub team a board is tied to, by a peer's team? Each question has a
// stored answer that stands for GATEWAY_ACCESS_RECHECK_S; past that GitHub (or the peer) is asked again and the answer
// recorded. When it cannot be asked the last answer stands, asked again only after a backoff, and not past
// GATEWAY_ACCESS_UNKNOWN_MS (24 h): then the person is refused until somebody answers. One lifecycle
// (src/auth/admission-lifecycle.ts) for all three; the rows are `PeopleStore`'s (src/auth/people.ts).
import { transition } from "@clankerlabs/common/core/lifecycle";
import type { Env, Settings } from "../shared/env.ts";
import { type BoardTeam, gateMode } from "../shared/gate.ts";
import {
  admissionLifecycle,
  type AdmissionColumns,
  admissionState,
} from "./admission-lifecycle.ts";
import { authStore } from "./client.ts";
import { AuthError } from "./errors.ts";
import { type GateAnswer, githubApp, repoGate } from "./github-app.ts";
import type { Answer, AnswerRow, Finding, Recorded } from "./people.ts";
import { gated, type GithubSettings, orgsInWords } from "./settings.ts";

/** Whether a person is let in. `unanswered`: nothing is known, because a first question could not be asked. */
export type Access =
  | { ok: true }
  | { ok: false; unanswered?: true; detail: string };

const OPEN: Access = { ok: true };

/** The repository gate, when there is one. Throws when it cannot be evaluated at all. */
export async function repoAccess(
  env: Settings,
  github: GithubSettings,
  login: string,
): Promise<GateAnswer> {
  if (!github.repos.length) return { ok: true, detail: null };
  const app = githubApp(env);
  if (!app)
    throw new AuthError(
      500,
      "misconfigured",
      "GATEWAY_GITHUB_REPOS needs a GitHub App (GATEWAY_GITHUB_APP_ID, GATEWAY_GITHUB_APP_KEY)",
    );
  return repoGate(app, github.repos, login, gateMode(env));
}

// Is `login` still in any of the organisations, asked with the App? "unasked": this App cannot ask one of them (it is not
// installed there), so the answer given at sign-in stands. A no stands only when every one answered no: an organisation
// that could not be asked may be the one that admitted them.
async function orgAnswer(
  env: Settings,
  github: GithubSettings,
  login: string,
): Promise<
  { is: "member" | "gone" | "unasked" } | { is: "unanswered"; detail: string }
> {
  const app = githubApp(env);
  if (!app) return { is: "unasked" };
  let skipped = false;
  let pending: string | null = null;
  for (const org of github.orgs) {
    const membership = await app.orgMember(org, login);
    if (membership.member) return { is: "member" };
    if (membership.unanswered) pending = membership.detail;
    if (membership.skipped) skipped = true;
  }
  if (pending !== null) return { is: "unanswered", detail: pending };
  return { is: skipped ? "unasked" : "gone" };
}

// Every gate this server has, asked of GitHub for one login. A definite no from any gate wins over one that did not answer.
async function askGates(
  env: Settings,
  github: GithubSettings,
  login: string,
): Promise<GateAnswer> {
  let unanswered: string | null = null;
  if (github.orgs.length) {
    const org = await orgAnswer(env, github, login);
    if (org.is === "gone")
      return {
        ok: false,
        detail: `${login} is no longer an active member of ${orgsInWords(github)}`,
      };
    if (org.is === "unanswered") unanswered = org.detail;
  }
  if (github.repos.length) {
    const repo = await repoAccess(env, github, login);
    if (!repo.ok && !repo.unanswered)
      return {
        ok: false,
        detail:
          repo.detail ??
          `${login} no longer has push access to ${github.repos.join(" or ")}`,
      };
    if (repo.unanswered) unanswered = repo.detail ?? "GitHub did not answer";
  }
  return unanswered === null
    ? { ok: true, detail: null }
    : { ok: false, unanswered: true, detail: unanswered };
}

/** One question about one person, and where its answers are kept. */
interface Question {
  /** Names the question, so that requests which ask it at once share one answer. */
  readonly key: string;
  readonly login: string;
  /** What could not be confirmed, in a sentence. */
  readonly confirm: string;
  /** What a refusal says when nobody gave a reason. */
  readonly refusal: string;
  readonly ask: () => Promise<GateAnswer>;
  readonly record: (finding: Finding) => Promise<Recorded>;
}

// One question at a time in this isolate; across isolates the checked-at guard of the write decides.
const asking = new Map<string, Promise<Access>>();

function shared(key: string, ask: () => Promise<Access>): Promise<Access> {
  const running = asking.get(key);
  if (running) return running;
  const flight = ask().finally(() => asking.delete(key));
  asking.set(key, flight);
  return flight;
}

const refused = (
  question: Question,
  ...reasons: (string | null | undefined)[]
): Access => ({
  ok: false,
  detail: reasons.find((r) => !!r) ?? question.refusal,
});

async function settle(
  github: GithubSettings,
  answer: AdmissionColumns & { access_detail?: string | null },
  now: number,
  question: Question,
): Promise<Access> {
  const { state, guards } = admissionState(answer, now, {
    recheckMs: github.recheckMs,
    ceilingMs: github.unknownMs,
  });
  const move = transition(admissionLifecycle, state, "request", guards);
  if (!move.ok)
    return {
      ok: false,
      detail: `${question.login} cannot be admitted (${move.reason})`,
    };
  const checked_at = answer.access_checked_at ?? null;
  if (move.effects.includes("recheck")) {
    const access = await shared(question.key, async () => {
      const found = await question.ask();
      const event = found.unanswered
        ? "recheck_unanswered"
        : found.ok
          ? "recheck_ok"
          : "recheck_refused";
      const { row, admitted } = await question.record({
        event,
        detail: found.detail,
        checked_at,
      });
      const open = row ? admitted : found.ok;
      return open ? OPEN : refused(question, found.detail, row?.access_detail);
    });
    return access.ok
      ? access
      : refused(question, access.detail, answer.access_detail);
  }
  if (move.effects.includes("record")) {
    // Unanswered for longer than the ceiling: recorded as a refusal, so every credential agrees.
    await question.record({ event: "expire", checked_at });
    return {
      ok: false,
      detail: `GitHub could not be asked for more than ${Math.round(github.unknownMs / 3_600_000)} h to confirm ${question.confirm}`,
    };
  }
  return move.effects.includes("deny")
    ? refused(question, answer.access_detail)
    : OPEN;
}

/** A person as their row says (or a credential's row joined with it). */
export type KnownPerson = AdmissionColumns & {
  login: string;
  github_id: number;
  person_guest: number | null;
  access_detail?: string | null;
};

/** Does this person still pass every gate? */
export async function accessStillOk(
  env: Env,
  github: GithubSettings,
  who: KnownPerson,
  now = Date.now(),
): Promise<Access> {
  if (!gated(github)) return OPEN;
  const { login, github_id } = who;
  // The user list is configuration: read at every request, no question to ask.
  if (github.users.length && !github.users.includes(login.toLowerCase()))
    return { ok: false, detail: `${login} is not in this server's user list` };
  if (!github.repos.length && !(github.orgs.length && githubApp(env))) {
    // The gates cannot be asked again, so the answer given at the last sign-in stands: for a person whose last
    // sign-in was as a guest it is "refused", and only signing in as a member changes it.
    return who.person_guest
      ? {
          ok: false,
          detail: `${login} was refused by this server's gates at their last sign-in and is a guest of a board, not a member`,
        }
      : OPEN;
  }
  return settle(github, who, now, {
    key: `person:${github_id}`,
    login,
    confirm: login,
    refusal: `${login} no longer has access`,
    ask: () => askGates(env, github, login),
    record: (finding) => authStore(env).people.recordPerson(github_id, finding),
  });
}

/** A question whose first answer comes only when somebody asks: a person's membership of a team. */
interface MembershipQuestion extends Question {
  readonly last: () => Promise<AnswerRow | null>;
  readonly first: (answer: Answer) => Promise<void>;
}

// A first question nobody could answer: when it may be asked again. In this isolate, and short.
const waiting = new Map<string, { until: number; detail: string }>();
const FIRST_ASK_WAIT_MS = 5_000;

async function membershipStillOk(
  github: GithubSettings,
  question: MembershipQuestion,
  now: number,
): Promise<Access> {
  const answer = await question.last();
  if (answer) return settle(github, answer, now, question);
  // Never asked: there is no last answer to stand in for one, so the one that knows being down is a refusal that is not a
  // "no". It is not asked again on every request while it is down.
  const wait = waiting.get(question.key);
  if (wait && wait.until > now)
    return { ok: false, unanswered: true, detail: wait.detail };
  return shared(question.key, async () => {
    const { ok, unanswered, detail } = await question.ask();
    if (unanswered) {
      for (const [k, v] of waiting)
        if (v.until <= Date.now()) waiting.delete(k);
      const why = detail ?? question.refusal;
      waiting.set(question.key, {
        until: Date.now() + FIRST_ASK_WAIT_MS,
        detail: why,
      });
      return { ok: false, unanswered: true, detail: why };
    }
    waiting.delete(question.key);
    await question.first({ ok, detail });
    return ok ? OPEN : { ok: false, detail: detail ?? question.refusal };
  });
}

/** Is `login` in this GitHub team right now? */
export async function teamStillOk(
  env: Env,
  github: GithubSettings,
  person: string,
  team: BoardTeam,
  now = Date.now(),
): Promise<Access> {
  const login = person.toLowerCase();
  const { people } = authStore(env);
  return membershipStillOk(
    github,
    {
      key: `team:${login}:${team.key}`,
      login,
      confirm: `${login} is in the ${team.key} team`,
      refusal: `${login} is not in the ${team.key} team`,
      last: () => people.teamAnswer(login, team.key),
      first: (answer) => people.firstTeamAnswer(login, team.key, answer),
      record: (finding) => people.recordTeam(login, team.key, finding),
      ask: async () => {
        const app = githubApp(env);
        if (!app)
          return {
            ok: false,
            unanswered: true,
            detail: `cannot read the ${team.key} team: this server has no GitHub App (GATEWAY_GITHUB_APP_ID, GATEWAY_GITHUB_APP_KEY)`,
          };
        const membership = await app.teamMember(team.org, team.slug, login);
        return {
          ok: membership.member,
          unanswered: !!membership.unanswered,
          detail: membership.detail,
        };
      },
    },
    now,
  );
}

/**
 * Is `login` in the team `team` (`org/slug`, as the PEER knows it) right now, on the peer's word? A person who leaves the
 * team loses what it gave within the recheck period, and a peer that cannot be asked is believed for the last answer
 * until the ceiling.
 */
export async function peerStillOk(
  env: Env,
  github: GithubSettings,
  { peer, team }: { peer: string; team: string },
  person: string,
  ask: () => Promise<GateAnswer>,
  now = Date.now(),
): Promise<Access> {
  const login = person.toLowerCase();
  const { people } = authStore(env);
  return membershipStillOk(
    github,
    {
      key: `peer:${peer}:${team}:${login}`,
      login,
      confirm: `${login} is in the ${team} team of ${peer}`,
      refusal: `${login} is not in the ${team} team of ${peer}`,
      last: () => people.peerAnswer(peer, team, login),
      first: (answer) => people.firstPeerAnswer(peer, team, login, answer),
      record: (finding) => people.recordPeer(peer, team, login, finding),
      ask,
    },
    now,
  );
}
