/**
 * JSONC — JSON with `//` and `/* *\/` comments and trailing commas — which
 * is what the Dev Containers spec allows in `devcontainer.json` (and what
 * VS Code writes). No dependency: the tolerant part is one pass that strips
 * comments and trailing commas OUTSIDE strings, and `JSON.parse` does the
 * rest, so an error message is JSON.parse's own, on the cleaned text.
 *
 * Deliberately NOT a general JSON5 reader: single-quoted strings, unquoted
 * keys, hex numbers and the rest are not in the spec, and accepting them
 * would let a file pass here that the reference CLI refuses.
 */
export function parseJsonc(text: string): unknown {
  return JSON.parse(stripJsonc(text));
}

/** The cleaned text: comments and trailing commas removed, everything else — string contents included — byte for byte. */
export function stripJsonc(input: string): string {
  const text = input.charCodeAt(0) === 0xfeff ? input.slice(1) : input;
  let out = "";
  let i = 0;
  const n = text.length;
  while (i < n) {
    const c = text[i]!;
    if (c === '"') {
      // A string: copy verbatim through the closing quote, honouring escapes.
      let j = i + 1;
      while (j < n && text[j] !== '"') {
        if (text[j] === "\\") j += 1;
        j += 1;
      }
      out += text.slice(i, j + 1);
      i = j + 1;
      continue;
    }
    if (c === "/" && text[i + 1] === "/") {
      while (i < n && text[i] !== "\n") i += 1;
      continue;
    }
    if (c === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      i = end === -1 ? n : end + 2;
      continue;
    }
    if (c === ",") {
      // A trailing comma: the next significant character (past whitespace
      // and comments) closes the container.
      let j = i + 1;
      for (;;) {
        while (j < n && /\s/.test(text[j]!)) j += 1;
        if (text[j] === "/" && text[j + 1] === "/") {
          while (j < n && text[j] !== "\n") j += 1;
          continue;
        }
        if (text[j] === "/" && text[j + 1] === "*") {
          const end = text.indexOf("*/", j + 2);
          j = end === -1 ? n : end + 2;
          continue;
        }
        break;
      }
      if (text[j] === "}" || text[j] === "]") {
        i += 1;
        continue;
      }
    }
    out += c;
    i += 1;
  }
  return out;
}
