// src/ask-text.ts -- a question's words, as the app shows them. The agent runner writes a question
// for every reader of the board, a terminal included: what it wants, the input as JSON, a numbered
// list of answers and how to type one. The app has buttons for the answers, so its card leaves out
// the last two, and shows a shell command as the command and not as JSON with its quotes escaped.
// Nothing the agent wants to do is ever left out: what this file does not recognize stays as written.

const HOW = /\n\nOnly [^\n]* can (?:answer|do this)\. [^\n]*$/;
const CHOICES = /\n\n\d+\. [^\n]*(?:\n\d+\. [^\n]*){0,2}$/;
const GUEST = /^\*\*[^\n]* asks me:\*\* */;
const INPUT = /```json\n([\s\S]*?)\n```/;
const NEEDED = /^\*\*Permission needed:\*\* *([^\n]*)/;
const HAND_OVER = /\n\nOpen the page and approve\. It shows you a code: [^\n]*$/;

/** The shell command of a question's input, when that input is a command and at most its description. */
function commandOf(text: string): string | null {
  const json = INPUT.exec(text)?.[1];
  if (!json) return null;
  try {
    const input: unknown = JSON.parse(json);
    if (typeof input !== 'object' || input === null) return null;
    const { command, description, ...rest } = input as Record<string, unknown>;
    if (Object.keys(rest).length || typeof command !== 'string' || !command.trim()) return null;
    return description === undefined || typeof description === 'string' ? command : null;
  } catch {
    return null; // a long input is cut by the runner: it stays as written
  }
}

/** A permission question for its card, in Markdown: what the agent wants, without how to type an answer. */
export function askWords(text: string): string {
  const said = text.replace(HOW, '').replace(CHOICES, '');
  const command = commandOf(said);
  // Three backticks in a command would end the block early: such an input stays as written.
  if (command === null || command.includes('```')) return said.replace(NEEDED, '**Wants to use:** $1');
  // The command stands once: the title is left out where it says the same.
  return said
    .replace(NEEDED, (_, title: string) => (title.trim() === command.trim() ? '**Wants to run a command:**' : `**Wants to run a command:** ${title}`))
    .replace(INPUT, () => `\`\`\`sh\n${command}\n\`\`\``);
}

/** What an agent wants to do, in plain text, for a row with Allow and Deny on it: the command, or the question's first line. */
export function askSubject(text: string): string {
  const command = commandOf(text);
  if (command !== null) return command.trim();
  const line = text.split('\n').find((x) => x.trim()) ?? '';
  return line.replace(/^\*\*Permission needed:\*\*\s*/, '').replace(/\*\*/g, '').trim();
}

/** What a teammate asks one of my agents, whole and as they wrote it. */
export const guestQuestion = (text: string): string => text.replace(HOW, '').replace(CHOICES, '').replace(GUEST, '');

/**
 * A sign-in for its card, in Markdown. The card has a button for the page (`url`) and, when the page
 * shows a code to paste, a field for it (`field`), so it leaves out the address and the terminal's way.
 */
export function signInWords(text: string, { url, field }: { url: string | null; field: boolean }): string {
  const said = text.replace(HOW, '');
  const short = field ? said.replace(HAND_OVER, '') : said;
  return url ? short.replace(`\n\n${url}`, '') : short;
}
