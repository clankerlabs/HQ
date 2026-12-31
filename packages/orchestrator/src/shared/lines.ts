import { StringDecoder } from "node:string_decoder";

/**
 * A child's output as whole lines. A chunk may end anywhere, inside a secret value too, so nothing is handed on
 * (and masked) before its line is complete.
 */
export function lineBuffer(onLine: (line: string) => void): {
  push(chunk: Buffer | string): void;
  end(): void;
} {
  let pending = "";
  const decoder = new StringDecoder("utf8");
  return {
    push(chunk) {
      pending += typeof chunk === "string" ? chunk : decoder.write(chunk);
      const lines = pending.split("\n");
      pending = lines.pop() ?? "";
      for (const line of lines) onLine(line);
    },
    end() {
      pending += decoder.end();
      if (pending) onLine(pending);
      pending = "";
    },
  };
}

/** The first line of what a program said. */
export const firstLine = (text: string): string =>
  text.trim().split("\n")[0]?.trim() || "(no output)";
