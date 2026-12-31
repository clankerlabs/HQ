// An agent's own sign-in. The harness's login asked its owner for a code, in a message on the board. The code is a secret, so
// it does not go on the board: the owner hands it here, and their agent reads it.
//
// `ask` is the id of the asking message, and it is read on the workspace's board before anything is kept: it must be a
// sign-in question (`ask=login`), still open, written by one of the OWNER's registered agents. The code is kept for the
// agents of theirs that write as that profile, whether the owner named one or not. Anything else (an ask that is missing,
// someone else's, or not written by an agent) is the same 404, so nothing is kept and nothing says which it was.
import { askBoardAs } from "../board/call.ts";
import { profileOf } from "../board/caller.ts";
import { json, Refused } from "../shared/http.ts";
import { at, type JsonObject, list, readJson, string } from "../shared/json.ts";
import { rows } from "../shared/sql.ts";
import { type Actor, agentParts, type WorkspaceHost } from "./host.ts";
import { LoginSecrets } from "./login-secrets.ts";

const SECRET_MAX = 8192;
const ASK_RE = /^[A-Za-z0-9_.:-]{1,128}$/;
const GIVEN_AGENT_RE = /^[A-Za-z0-9_-]{1,64}$/;

const nothingToRead = (): Refused =>
  new Refused(404, "not_found", "nothing to read");
const notYours = (): Refused =>
  new Refused(
    404,
    "not_found",
    "none of your agents asked for a sign-in code with that message",
  );

export class AgentLogin {
  readonly #host: WorkspaceHost;
  readonly #secrets = new LoginSecrets();
  constructor(host: WorkspaceHost) {
    this.#host = host;
  }

  /** The owner hands over what their sign-in page showed. `id` is the owner or one of their agents. */
  async submit(id: string, body: JsonObject, actor: Actor): Promise<Response> {
    const { owner, label: named } = agentParts(id) ?? { owner: id, label: "" };
    if (actor.id !== owner)
      throw new Refused(
        403,
        "not_owner",
        `only ${owner} signs their agents in`,
      );
    const ask = String(body.ask ?? "");
    if (!ASK_RE.test(ask))
      throw new Refused(
        400,
        "bad_ask",
        "ask is the id of the message that asked",
      );
    const secret = string(body.secret).trim();
    if (!secret)
      throw new Refused(400, "empty", "paste what the sign-in page showed you");
    if (secret.length > SECRET_MAX)
      throw new Refused(
        400,
        "too_long",
        "that is longer than any sign-in code",
      );
    const label = named || givenAgent(owner, string(body.agent));
    const asked = await this.#askedBy(owner, ask);
    // A label and its profile differ when the label holds characters a profile cannot.
    const labels = rows<{ id: string }>(this.#host.sql, "SELECT id FROM agents")
      .map((agent) => agentParts(agent.id))
      .filter((parts) => parts?.owner === owner)
      .map((parts) => parts?.label ?? "")
      .filter((name) => profileOf(name) === asked.profile);
    if (!labels.length || (label && profileOf(label) !== asked.profile))
      throw notYours();
    if (asked.isAnswered)
      throw new Refused(
        409,
        "closed",
        "that sign-in is already over; ask your agent to try again",
      );
    for (const name of labels) this.#secrets.put(owner, name, ask, secret);
    return json({ ok: true });
  }

  /** The profile that wrote the sign-in question `ask` for this owner, and whether it was answered. */
  async #askedBy(
    owner: string,
    ask: string,
  ): Promise<{ profile: string; isAnswered: boolean }> {
    const board = askBoardAs(
      this.#host.env,
      { login: owner, label: null },
      this.#host.name,
    );
    if (!board)
      throw new Refused(
        501,
        "board_unavailable",
        "this server runs no board for this workspace to read the question on",
      );
    const response = await board(
      "GET",
      `/messages/${encodeURIComponent(ask)}`,
    ).catch(() => null);
    const thread = response?.ok ? await readJson(response) : null;
    // A reply's id answers with its thread: the asking message is the one with this id.
    const message = [
      at(thread, "message"),
      ...list(at(thread, "replies")),
    ].find((m) => at(m, "id") === ask);
    const profile = string(at(message, "by", "profile"));
    const isOwners =
      string(at(message, "by", "principal")).toLowerCase() ===
      `gateway:user:${owner.toLowerCase()}`;
    if (at(message, "labels", "ask") !== "login" || !profile || !isOwners)
      throw notYours();
    return { profile, isAnswered: !!at(message, "labels", "answer") };
  }

  /** What the owner handed over for that ask, for the agent alone. */
  read(id: string, ask: string, actor: Actor): Response {
    const { owner, label } = this.#self(id, actor);
    const secret = this.#secrets.read(owner, label, ask);
    if (secret === null) throw nothingToRead();
    return json({ secret });
  }

  /** The agent is done with it. */
  consume(id: string, ask: string, actor: Actor): Response {
    const { owner, label } = this.#self(id, actor);
    if (!this.#secrets.consume(owner, label, ask)) throw nothingToRead();
    return json({ ok: true });
  }

  #self(id: string, actor: Actor): { owner: string; label: string } {
    const parts = actor.id === id ? agentParts(id) : null;
    if (!parts) throw nothingToRead();
    return parts;
  }
}

function givenAgent(owner: string, given: string): string {
  const label = given.startsWith(`${owner}.`)
    ? given.slice(owner.length + 1)
    : given;
  if (label && !GIVEN_AGENT_RE.test(label))
    throw new Refused(
      400,
      "bad_agent",
      "agent is the name of one of your agents",
    );
  return label;
}
