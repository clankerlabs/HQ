// Renders a public template: `{{name}}` is replaced by the value the exporter supplies. A placeholder
// with no value, or a value that is not a string, is an error naming it: a copy never ships an
// unfilled `{{...}}` by accident.
//
// A template may hold a section, on lines of their own:
//
//   {{#name}}      kept when the exporter supplies a non-empty value for `name`
//   {{^name}}      kept when it supplies none
//   {{/name}}      the end of either
//
// Only the values the target DECLARES (`siteDomain`, `pagesProject`, `appDomain`, `appPagesProject`,
// `stateAccountId`: D3 of docs/replicator.md) are optional, so a section is how a template says "this, only
// where the target declared it". A section may hold sections of OTHER names (a template says "the landing
// page, and the app too" by putting one inside the other), never one of its own name, and one that is not
// closed is an error.

const PLACEHOLDER = /\{\{\s*([A-Za-z][A-Za-z0-9]*)\s*\}\}/g;
const SECTION =
  /^[ \t]*\{\{([#^])\s*([A-Za-z][A-Za-z0-9]*)\s*\}\}[ \t]*\n([\s\S]*?)^[ \t]*\{\{\/\s*\2\s*\}\}[ \t]*(?:\n|$)/gm;
const MARKER = /\{\{[#^/]/;

/** What a template may name, each with its text. */
export type TemplateValues = Readonly<Record<string, string | undefined>>;

const has = (values: TemplateValues, key: string) =>
  typeof values[key] === "string" && values[key] !== "";

/** The deepest a template may nest its sections: a loop that never ends is not a template. */
const DEPTH = 6;

/** Keeps the sections the values ask for and drops the markers; what is left holds only placeholders. */
function sections(text: string, values: TemplateValues): string {
  let out = text;
  for (let pass = 0; pass < DEPTH && new RegExp(SECTION).test(out); pass++)
    out = out.replace(SECTION, (_, kind: string, key: string, body: string) =>
      has(values, key) === (kind === "#") ? body : "",
    );
  const left = out.match(MARKER);
  if (left)
    throw new Error(
      `template has a section marker that is not a whole, closed section on its own lines: ${out.slice(left.index, left.index! + 24).split("\n")[0]}`,
    );
  return out;
}

/** The names of the placeholders a template fills (the names of its sections are not among them). */
export function placeholders(text: string): string[] {
  const body = text.replace(SECTION, (_, __, ___, inner: string) => inner);
  return [...new Set([...body.matchAll(PLACEHOLDER)].map((m) => m[1]!))];
}

export function render(text: string, values: TemplateValues): string {
  const kept = sections(text, values);
  const missing = placeholders(kept).filter((k) => !has(values, k));
  if (missing.length)
    throw new Error(
      `template has placeholders with no value: ${missing.join(", ")}`,
    );
  return kept.replace(PLACEHOLDER, (_, k: string) => values[k]!);
}
