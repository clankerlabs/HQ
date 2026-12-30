/**
 * JSONC — JSON with `//` and `/* *\/` comments and trailing commas — which
 * is what the Dev Containers spec allows in `devcontainer.json` (and what
 * VS Code writes). No dependency: the tolerant part is one pass that strips
 * comments and trailing commas OUTSIDE strings, and `JSON.parse` does the
 * rest, so an error message is JSON.parse's own, on the cleaned text.
 *
 * A key written twice in one object is REFUSED, by name and line. `JSON.parse` keeps the last one without a
 * word, so a second `"features"` block silently replaced the first and nothing noticed (YAML files are
 * already refused for it by the YAML reader).
 *
 * Deliberately NOT a general JSON5 reader: single-quoted strings, unquoted
 * keys, hex numbers and the rest are not in the spec, and accepting them
 * would let a file pass here that the reference CLI refuses.
 */
export function parseJsonc(text: string): unknown {
  const cleaned = stripJsonc(text);
  const value = JSON.parse(cleaned);
  const dup = findDuplicateKey(cleaned);
  if (dup)
    throw new Error(
      `the key "${dup}" is written twice in one object; the last one would silently win, so merge them into one`,
    );
  return value;
}

/**
 * The first key (as a dotted path) that an object of valid JSON text names twice. One pass over the tokens: a
 * string followed by `:` is a key of the innermost object.
 */
function findDuplicateKey(json: string): string | undefined {
  const stack: (Set<string> | null)[] = [];
  const path: string[] = [];
  let lastKey = "";
  const n = json.length;
  for (let i = 0; i < n; i += 1) {
    const c = json[i]!;
    if (c === "{") {
      stack.push(new Set());
      path.push(lastKey);
    } else if (c === "[") {
      stack.push(null);
      path.push(lastKey);
    } else if (c === "}" || c === "]") {
      stack.pop();
      path.pop();
    } else if (c === '"') {
      let j = i + 1;
      while (j < n && json[j] !== '"') {
        if (json[j] === "\\") j += 1;
        j += 1;
      }
      let k = j + 1;
      while (k < n && /\s/.test(json[k]!)) k += 1;
      const frame = stack[stack.length - 1];
      if (json[k] === ":" && frame) {
        const key = JSON.parse(json.slice(i, j + 1)) as string;
        if (frame.has(key)) return [...path.slice(1), key].join(".");
        frame.add(key);
        lastKey = key;
      }
      i = j;
    }
  }
  return undefined;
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

export const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
