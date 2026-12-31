// A strict reader of OSC 7501 reports, written from grammar.json (the revision's grammar and limits
// restated as data). It is used by tests only: it refuses what a lenient terminal would pass over
// (an unknown key, a repeated key, a value outside the character set, a record past a limit, text
// with a control character in it), so a test that feeds it what the runner wrote holds the runner to
// the whole grammar. The runner itself never reads reports.
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const grammar = JSON.parse(
  readFileSync(
    path.join(path.dirname(fileURLToPath(import.meta.url)), "grammar.json"),
    "utf8",
  ),
);
const re: Record<string, RegExp> = Object.fromEntries(
  Object.entries<string>(grammar.patterns).map(([k, v]) => [k, new RegExp(v)]),
);
const ESC = "\x1b";
const OSC = `${ESC}]7501;`;
const ST = `${ESC}\\`;
// A report's text must hold no control character: the pattern is the check.
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;

/** Decodes standard base64 as UTF-8, or null when it is not base64 or not valid UTF-8. */
function decode(value: string) {
  if (!re.base64!.test(value)) return null;
  const bytes = Buffer.from(value, "base64");
  if (bytes.toString("base64") !== value) return null;
  try {
    return {
      text: new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(
        bytes,
      ),
      bytes: bytes.length,
    };
  } catch {
    return null;
  }
}

/** What a sequence holds, or why it is not one. */
interface Parsed {
  ok: boolean;
  report?: Record<string, string>;
  problems?: string[];
}

/**
 * One sequence, introducer to terminator, as `{ ok: true, report }` or `{ ok: false, problems }`.
 * `report` holds each key's value; `msg` and `title` are decoded.
 */
export function parse(sequence: string): Parsed {
  const problems: string[] = [];
  const bad = (why: string) => problems.push(why);
  const s = String(sequence);
  const L = grammar.limits;
  if (Buffer.byteLength(s) > L.sequenceBytes)
    bad(
      `the sequence is ${Buffer.byteLength(s)} bytes: more than ${L.sequenceBytes}`,
    );
  if (!s.startsWith(OSC))
    return {
      ok: false,
      problems: [...problems, "it does not start with ESC ] 7501 ;"],
    };
  if (!s.endsWith(ST))
    return {
      ok: false,
      problems: [...problems, "it does not end with ESC \\"],
    };
  const body = s.slice(OSC.length, -ST.length);
  const report: Record<string, string> = {};
  for (const pair of body.split(grammar.separator)) {
    const eq = pair.indexOf("=");
    if (eq < 0) {
      bad(`"${pair}" is not key=value`);
      continue;
    }
    const key = pair.slice(0, eq);
    const value = pair.slice(eq + 1);
    if (!re.key!.test(key) || Buffer.byteLength(key) > L.keyBytes)
      bad(`key "${key}" is not [a-z]+ of at most ${L.keyBytes} bytes`);
    else if (!grammar.keys.includes(key))
      bad(`key "${key}" is not one of ${grammar.keys.join(", ")}`);
    if (key in report) bad(`key "${key}" is given twice`);
    if (!re.value!.test(value))
      bad(`the value of "${key}" has a character outside [A-Za-z0-9_.,+/=-]`);
    report[key] = value;
  }
  const need =
    report.state === "clear"
      ? grammar.required.clear
      : grammar.required.default;
  for (const key of need) if (!(key in report)) bad(`"${key}" is missing`);
  if ("state" in report && !grammar.states.includes(report.state))
    bad(`state "${report.state}" is not one of ${grammar.states.join(", ")}`);
  if ("kind" in report) {
    if (!grammar.kinds.includes(report.kind))
      bad(`kind "${report.kind}" is not one of ${grammar.kinds.join(", ")}`);
    if (report.state !== grammar.kindOnlyWith)
      bad(`kind goes with state=${grammar.kindOnlyWith} only`);
  }
  if ("id" in report) {
    const segments = report.id!.split("/");
    if (Buffer.byteLength(report.id!) > L.idBytes)
      bad(`id is more than ${L.idBytes} bytes`);
    if (segments.length > L.idDepth)
      bad(`id is ${segments.length} levels deep: more than ${L.idDepth}`);
    if (!segments.every((x) => re.idSegment!.test(x)))
      bad(`id "${report.id}" has a segment outside [A-Za-z0-9_.+-]{1,32}`);
  }
  if ("app" in report && !re.app!.test(report.app!))
    bad(`app "${report.app}" is outside [A-Za-z0-9_.+-]{1,32}`);
  for (const [key, encodedMax, decodedMax] of [
    ["msg", L.msgEncodedBytes, L.msgDecodedBytes],
    ["title", L.titleEncodedBytes, L.titleDecodedBytes],
  ]) {
    const encoded = report[key];
    if (encoded === undefined) continue;
    const text = decode(encoded);
    if (encoded.length > encodedMax)
      bad(`${key} is ${encoded.length} bytes encoded: more than ${encodedMax}`);
    if (!text) bad(`${key} is not base64 of UTF-8`);
    else {
      if (text.bytes > decodedMax)
        bad(`${key} is ${text.bytes} bytes decoded: more than ${decodedMax}`);
      if (CONTROL.test(text.text)) bad(`${key} has a control character`);
      report[key] = text.text;
    }
  }
  return problems.length ? { ok: false, problems } : { ok: true, report };
}

/** What a terminal behind tmux receives of a passthrough: each `ESC P tmux ; ... ESC \` with its ESCs un-doubled. */
export function unwrapTmux(bytes: string | Buffer) {
  const passthrough = new RegExp(
    `${ESC}Ptmux;((?:[^${ESC}]|${ESC}${ESC})*)${ESC}\\\\`,
    "g",
  );
  return String(bytes).replace(passthrough, (_, inner) =>
    inner.replaceAll(ESC + ESC, ESC),
  );
}

/** Every sequence in a stream of bytes, each parsed; text between them is returned as `rest`. */
export function sequences(stream: string | Buffer) {
  const out: ({ sequence: string } & Parsed)[] = [];
  const s = String(stream);
  let rest = "";
  let at = 0;
  for (;;) {
    const from = s.indexOf(OSC, at);
    if (from < 0) {
      rest += s.slice(at);
      break;
    }
    rest += s.slice(at, from);
    const to = s.indexOf(ST, from);
    if (to < 0) {
      out.push({ sequence: s.slice(from), ...parse(s.slice(from)) });
      break;
    }
    const sequence = s.slice(from, to + ST.length);
    out.push({ sequence, ...parse(sequence) });
    at = to + ST.length;
  }
  return { sequences: out, rest };
}
