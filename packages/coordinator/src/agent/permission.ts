// A permission question: the choices the agent offers, as the card shows them, and which one an answer names.
import { cardText } from "./text.ts";

/** A choice as the agent offers it (ACP PermissionOption). */
export interface PermissionOption {
  optionId: string;
  kind?: string;
  name?: string;
}

/** A choice as the card lists it. */
export interface Choice {
  n: number;
  optionId: string;
  kind: string;
  name: string;
}

/** The choice an answer names; `ambiguous` when more than one is of the kind it names. */
interface Chosen {
  answer: string | null;
  option: Choice | null;
  ambiguous: boolean;
}

/**
 * The choices of a permission question as its card lists them: [{ n, optionId, kind, name }]. The
 * number is the choice's place in the agent's own list; the name is the agent's own label for it,
 * which says what the choice allows (ACP: the `kind` is only a hint).
 */
export function optionList(options: unknown): Choice[] {
  return (Array.isArray(options) ? options : [])
    .filter((o) => o && typeof o.optionId === "string")
    .slice(0, 20)
    .map((o, i) => ({
      n: i + 1,
      optionId: o.optionId,
      kind: String(o.kind ?? ""),
      name: cardText(o.name ?? "", 160) || o.optionId,
    }));
}

/** The choice of a question that says no: its `reject_once`, else its `reject_always`; null when it has none. */
export function rejectOption(options: unknown): Choice | null {
  const list = optionList(options);
  return (
    list.find((o) => o.kind === "reject_once") ??
    list.find((o) => o.kind === "reject_always") ??
    null
  );
}

// The word the board's label keeps for a choice: what kind of answer it was.
const answerWord = (option: Choice): string =>
  option.kind.startsWith("reject")
    ? "deny"
    : option.kind === "allow_always"
      ? "allow_session"
      : "allow";

/**
 * Which choice of a permission question an answer names: { answer, option, ambiguous }.
 *   `#n`             the choice with that number;
 *   `allow`          the one `allow_once` choice;
 *   `allow_session`  the one `allow_always` choice, else the one `allow_once`;
 *   `deny`           the choice that says no (rejectOption).
 * A word is taken only when ONE choice of its kind exists: two "always" choices differ in what
 * they allow (this session, every session, a rule that is saved), and the first is not what the
 * owner meant. `ambiguous` says so, and the owner answers with a number. `option` null with
 * `answer: "deny"` is a no to a question that offers no way to say it. `answer` null: the answer
 * names nothing here.
 */
export function chooseOption(options: unknown, said: string): Chosen {
  const list = optionList(options);
  const numbered = /^#([0-9]{1,2})$/.exec(said);
  if (numbered) {
    const option = list[Number(numbered[1]) - 1] ?? null;
    return {
      answer: option ? answerWord(option) : null,
      option,
      ambiguous: false,
    };
  }
  if (said === "deny")
    return { answer: "deny", option: rejectOption(options), ambiguous: false };
  // A yes for the session falls back to a yes for this once, where that is all the question offers.
  const kinds = [
    ...(said === "allow_session"
      ? [["allow_always", "allow_session"] as const]
      : []),
    ...(said === "allow_session" || said === "allow"
      ? [["allow_once", "allow"] as const]
      : []),
  ];
  for (const [kind, answer] of kinds) {
    const [option, another] = list.filter((o) => o.kind === kind);
    if (another) return { answer: null, option: null, ambiguous: true };
    if (option) return { answer, option, ambiguous: false };
  }
  return { answer: null, option: null, ambiguous: false };
}

/** One line for a tool call: its title (never its raw input). */
export function toolTitle(call: { title?: unknown; kind?: unknown }): string {
  return cardText(String(call.title ?? call.kind ?? ""), 300) || "a tool";
}
