import { shellQuote } from "../host/shell.js";

/** The delimiter of every heredoc the engine writes into a script (a file's content must never hold it). */
const EOF_MARK = "FACTORY_FILE_EOF";

/**
 * Text for the inside of a DOUBLE-quoted shell string (an `echo "…"` message):
 * every character the shell would still read there (`\`, `"`, `$`, a backtick)
 * escaped and every line break folded to a blank, so a repository name, a
 * branch or a path a member chose can print but never run. Anything that is
 * not a constant of the engine goes through this or `shellQuote`, nothing else.
 */
export function dq(value: string): string {
  return value.replace(/[\r\n]+/g, " ").replace(/[\\"$`]/g, "\\$&");
}

export function heredoc(file: string, content: string, mode: string): string {
  if (content.includes(EOF_MARK))
    throw new Error(`${file} contains the heredoc delimiter ${EOF_MARK}`);
  return `cat > ${shellQuote(file)} <<'${EOF_MARK}'
${content.replace(/\n$/, "")}
${EOF_MARK}
chmod ${mode} ${shellQuote(file)}
`;
}
