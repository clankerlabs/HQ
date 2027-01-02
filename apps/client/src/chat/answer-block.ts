// src/chat/answer-block.ts -- a block my agent writes in its answer for the app to show as a card with a button: an automation
// (src/connectors/automation.ts), a goal split into tasks (src/team/split.ts). The agent only proposes; my tap on the card does it.

/** An answer without its block called `name`, and what the block proposes. While it is written (`going`) the block is only left out; one that `read` cannot use stays as it is written. */
export function cutBlock<T>(
  answer: string,
  name: string,
  read: (value: unknown) => T | null,
  going = false,
): { said: string; proposal: T | null } {
  const m = new RegExp(
    `(?:^|\\n)\`\`\`${name}[ \\t]*(?:\\n([\\s\\S]*?)(?:\\n?\`\`\`[ \\t]*(?=\\n|$)|$)|$)`,
  ).exec(answer);
  if (!m) return { said: answer, proposal: null };
  const proposal = read(parsed(m[1] ?? ""));
  if (!proposal && !going) return { said: answer, proposal: null };
  return {
    said: `${answer.slice(0, m.index)}${answer.slice(m.index + m[0].length)}`.trim(),
    proposal: going ? null : proposal,
  };
}

function parsed(json: string): unknown {
  try {
    return JSON.parse(json);
  } catch {
    return null;
  }
}
