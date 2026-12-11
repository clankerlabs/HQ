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

const has = (values, key) =>
  typeof values[key] === "string" && values[key] !== "";

/** The deepest a template may nest its sections: a loop that never ends is not a template. */
const DEPTH = 6;

/** Keeps the sections the values ask for and drops the markers; what is left holds only placeholders. */
function sections(text, values) {
  let out = text;
  for (let pass = 0; pass < DEPTH && new RegExp(SECTION).test(out); pass++)
    out = out.replace(SECTION, (_, kind, key, body) =>
      has(values, key) === (kind === "#") ? body : "",
    );
  const left = out.match(MARKER);
  if (left)
    throw new Error(
      `template has a section marker that is not a whole, closed section on its own lines: ${left.input.slice(left.index, left.index + 24).split("\n")[0]}`,
    );
  return out;
}

/** The names of the placeholders a template fills (the names of its sections are not among them). */
export function placeholders(text) {
  const body = text.replace(SECTION, (_, __, ___, inner) => inner);
  return [...new Set([...body.matchAll(PLACEHOLDER)].map((m) => m[1]))];
}

/** The names a template's sections ask about. */
export function sectionNames(text) {
  return [...new Set([...text.matchAll(SECTION)].map((m) => m[2]))];
}

export function render(text, values) {
  const kept = sections(text, values);
  const missing = placeholders(kept).filter(
    (k) => typeof values[k] !== "string" || values[k] === "",
  );
  if (missing.length)
    throw new Error(
      `template has placeholders with no value: ${missing.join(", ")}`,
    );
  return kept.replace(PLACEHOLDER, (_, k) => values[k]);
}
