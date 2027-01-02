// The Auth object: the one store of sign-ins, of what this gateway knows about a person, and of everything of theirs that
// has to be in one place. Only the Worker and the other objects reach it (`authStore(env)`), never a client directly.
//
// Its parts each keep their own tables and are typed calls: `authStore(env).tokens.verify(token)`. The one thing that
// still arrives as a request is a browser's (Better Auth's start and callback, and the bridge).
import { DurableObject } from "cloudflare:workers";
import { FrontendStore } from "../board/frontend-store.ts";
import { ConnectionStore } from "../connect/store.ts";
import type { Env } from "../shared/env.ts";
import { PushStore } from "../push/store.ts";
import { migrate } from "../shared/sql.ts";
import { ShareStore } from "../shares/store.ts";
import { ScheduleAsksStore } from "../tools/asks.ts";
import { ToolsPeopleStore } from "../tools/people.ts";
import { PeopleStore } from "./people.ts";
import { RateLimitStore } from "./rate-limits.ts";
import { AUTH_MIGRATIONS } from "./migrations.ts";
import type { StoreHost } from "./store.ts";
import { TicketStore } from "./tickets.ts";
import { TokenStore } from "./tokens.ts";
import { WebSignIn } from "./web-sign-in.ts";

export class Auth extends DurableObject<Env> {
  readonly #tokens: TokenStore;
  readonly #people: PeopleStore;
  readonly #tickets: TicketStore;
  readonly #limits: RateLimitStore;
  readonly #connections: ConnectionStore;
  readonly #push: PushStore;
  readonly #frontends: FrontendStore;
  readonly #shares: ShareStore;
  readonly #toolsPeople: ToolsPeopleStore;
  readonly #scheduleAsks: ScheduleAsksStore;
  readonly #webSignIn: WebSignIn;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    migrate(ctx.storage, AUTH_MIGRATIONS);
    const host: StoreHost = {
      env,
      storage: ctx.storage,
      arm: (now) => this.#arm(now),
    };
    this.#tokens = new TokenStore(host);
    this.#people = new PeopleStore(host);
    this.#tickets = new TicketStore(host);
    this.#limits = new RateLimitStore(host);
    this.#connections = new ConnectionStore(host);
    this.#push = new PushStore(host, this.#limits);
    this.#frontends = new FrontendStore(host);
    this.#shares = new ShareStore(host);
    this.#toolsPeople = new ToolsPeopleStore(host);
    this.#scheduleAsks = new ScheduleAsksStore(host, this.#push);
    this.#webSignIn = new WebSignIn(ctx, env, (what) =>
      this.#tokens.mint(what),
    );
    this.#toolsPeople.lookAtManagers();
    // A restart with something still owed (a revoke, a row about to expire) sets the alarm again.
    ctx.blockConcurrencyWhile(() => this.#arm());
  }

  get tokens(): TokenStore {
    return this.#tokens;
  }
  get people(): PeopleStore {
    return this.#people;
  }
  get tickets(): TicketStore {
    return this.#tickets;
  }
  get limits(): RateLimitStore {
    return this.#limits;
  }
  get connections(): ConnectionStore {
    return this.#connections;
  }
  get push(): PushStore {
    return this.#push;
  }
  get frontends(): FrontendStore {
    return this.#frontends;
  }
  get shares(): ShareStore {
    return this.#shares;
  }
  get toolsPeople(): ToolsPeopleStore {
    return this.#toolsPeople;
  }
  get scheduleAsks(): ScheduleAsksStore {
    return this.#scheduleAsks;
  }

  /** A browser's request the Worker sent on: the web sign-in's. */
  override async fetch(request: Request): Promise<Response> {
    const answer = this.#answer(request);
    // Kept going when the browser drops the request: what the sign-in left still gets its sweep.
    this.ctx.waitUntil(answer.catch(() => undefined));
    return answer;
  }

  async #answer(request: Request): Promise<Response> {
    const response = await this.#webSignIn.fetch(request, new URL(request.url));
    await this.#arm();
    return response;
  }

  // One clock for everything that expires or is owed, in the order the parts are looked at.
  get #clocked() {
    return [
      this.#tickets,
      this.#tokens,
      this.#frontends,
      this.#limits,
      this.#shares,
      this.#webSignIn,
      this.#push,
      this.#connections,
      this.#toolsPeople,
      this.#scheduleAsks,
    ];
  }

  override async alarm(): Promise<void> {
    const now = Date.now();
    for (const part of this.#clocked) await part.sweep(now);
    // The alarm that just ran is spent, whatever `getAlarm` still says.
    await this.#arm(Date.now(), { replace: true });
  }

  // Sets the alarm to the earliest moment a part needs it, unless an earlier one is set.
  async #arm(now = Date.now(), { replace = false } = {}): Promise<void> {
    const due = this.#clocked.flatMap((part) => part.nextDue() ?? []);
    if (!due.length) return;
    const at = Math.min(...due);
    const current = replace ? null : await this.ctx.storage.getAlarm();
    if (current === null || at < current)
      await this.ctx.storage.setAlarm(Math.max(at, now));
  }
}
