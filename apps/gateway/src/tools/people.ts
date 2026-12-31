// What the Auth object keeps of who went in at the tools server, and the look that sees them out. A session or a key there
// outlives a sign-in here, so everyone who went in is asked about again every hour (the same gates as every request
// here), and one who lost their access is removed there, which ends all of it. The same look makes the managers of this
// gateway admins there: they add the team's shared accounts.
import { messageOf } from "@clankerlabs/common/core/values";
import { accessStillOk } from "../auth/access.ts";
import { authStore } from "../auth/client.ts";
import type { Person } from "../auth/errors.ts";
import { githubSettings } from "../auth/settings.ts";
import { Store } from "../auth/store.ts";
import { row, rows } from "../shared/sql.ts";
import { type AdminSession, adminSession } from "./members.ts";
import { managersOf, memberId, toolsSettings } from "./settings.ts";

const CHECK_MS = 60 * 60_000;
/** How long a manager is given to arrive there with their ID token before they are made an admin. */
const SETTLE_MS = 15_000;
/** How soon a look that failed is made again. */
const RETRY_MS = 5 * 60_000;
const BATCH = 50;

type Inside = { github_id: number; login: string; seat: number };
/** How a look at one person ended: they stay, they were removed there, or they should be and there is no server to ask. */
type Looked = "stays" | "removed" | "refused";

export class ToolsPeopleStore extends Store {
  get #checkEvery(): number {
    return Number(this.host.env.GATEWAY_TOOLS_CHECK_MS) || CHECK_MS;
  }
  #manages(login: string): boolean {
    return managersOf(this.host.env).includes(login);
  }

  /** The person goes in there now. Answers their seat. */
  async enter({ github_id, login }: Person): Promise<number> {
    const now = Date.now();
    const { seat } = row<{ seat: number }>(
      this.sql,
      `INSERT INTO tools_people (github_id, login, seat, inside, check_at) VALUES (?, ?, 1, 1, ?)
       ON CONFLICT (github_id) DO UPDATE SET login = excluded.login, inside = 1, check_at = excluded.check_at
       RETURNING seat`,
      github_id,
      login,
      now +
        (this.#manages(login)
          ? Math.min(SETTLE_MS, this.#checkEvery)
          : this.#checkEvery),
    );
    await this.host.arm(now);
    return seat;
  }

  /** This gateway started, and who manages it may have changed: a manager who is in there already is looked at now. */
  lookAtManagers(): void {
    for (const login of managersOf(this.host.env))
      rows(
        this.sql,
        "UPDATE tools_people SET check_at = 0 WHERE inside = 1 AND login = ?",
        login,
      );
  }

  override nextDue(): number | null {
    return row<{ at: number | null }>(
      this.sql,
      "SELECT MIN(check_at) AS at FROM tools_people WHERE inside = 1",
    ).at;
  }

  override async sweep(now: number): Promise<void> {
    const due = rows<Inside>(
      this.sql,
      "SELECT github_id, login, seat FROM tools_people WHERE inside = 1 AND check_at <= ? ORDER BY check_at LIMIT ?",
      now,
      BATCH,
    );
    const settings = toolsSettings(this.host.env);
    // One sign-in there serves the whole round, and only a round with something to do there makes it.
    let session: Promise<AdminSession> | null = null;
    const admin = settings && (() => (session ??= adminSession(settings)));
    const retry = Math.min(RETRY_MS, this.#checkEvery);
    for (const who of due) {
      const looked = await this.#look(who, admin).catch(
        (e: unknown): Looked => {
          console.error(
            JSON.stringify({
              tools: "check_failed",
              login: who.login,
              error: messageOf(e).slice(0, 200),
            }),
          );
          return "refused";
        },
      );
      if (looked === "removed")
        rows(
          this.sql,
          "UPDATE tools_people SET inside = 0, seat = seat + 1 WHERE github_id = ? AND seat = ?",
          who.github_id,
          who.seat,
        );
      else
        rows(
          this.sql,
          "UPDATE tools_people SET check_at = ? WHERE github_id = ?",
          now + (looked === "stays" ? this.#checkEvery : retry),
          who.github_id,
        );
    }
    await (session as Promise<AdminSession> | null)
      ?.then((a) => a.end())
      .catch(() => undefined);
  }

  async #look(
    who: Inside,
    admin: (() => Promise<AdminSession>) | null,
  ): Promise<Looked> {
    const { env } = this.host;
    const person = await authStore(env).people.byId(who.github_id);
    if (!person) throw new Error("nobody is known by that account");
    const access = await accessStillOk(env, githubSettings(env), person);
    const member = memberId(who.github_id, who.seat);
    if (access.ok) {
      if (admin && this.#manages(who.login))
        await (await admin()).promote(member);
      return "stays";
    }
    if (!admin) return "refused";
    await (await admin()).remove(member);
    console.log(
      JSON.stringify({
        tools: "removed",
        login: who.login,
        detail: access.detail,
      }),
    );
    return "removed";
  }
}
