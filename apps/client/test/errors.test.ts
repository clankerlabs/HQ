import test from "node:test";
import assert from "node:assert/strict";

import { friendly } from "../src/app/errors.ts";
import { CONNECT, ERRORS, LOGIN, RUN } from "../src/copy/index.ts";

// The sentences, the codes and the sheets' own sentences, read by a string key.
const SENTENCES: Readonly<Record<string, unknown>> = ERRORS;
const BY_CODE: Readonly<Record<string, string | undefined>> = ERRORS.byCode;
const RUN_ERRORS: Readonly<Record<string, string | undefined>> = RUN.errors;

// What a person must never read in an error: a status, a code, "HTTP", "undefined".
const RAW = /\b\d{3}\b|\bHTTP\b|undefined|\[object|Error:|_[a-z]+\b/;

test("every error a person can see is one sentence of what happened and what to do, never a code or a status", () => {
  const said: [string, string][] = [];
  for (const [k, v] of Object.entries(ERRORS))
    if (typeof v === "string") said.push([`ERRORS.${k}`, v]);
  for (const [k, v] of Object.entries(RUN.errors))
    said.push([`RUN.errors.${k}`, v]);
  for (const [k, v] of Object.entries(CONNECT.errors))
    said.push([`CONNECT.errors.${k}`, v]);
  for (const [k, v] of Object.entries(LOGIN.errors))
    said.push([`LOGIN.errors.${k}`, v]);
  said.push(
    ["CONNECT.errorOther", CONNECT.errorOther],
    ["RUN.errorOther", RUN.errorOther],
  );
  for (const [path, text] of said) {
    assert.match(text, /^[A-Z].*[.]$/, `${path} is a sentence: "${text}"`);
    assert.ok(!RAW.test(text), `${path} shows a raw detail: "${text}"`);
  }
});

test("the table: every code copy.ts knows gets its own sentence, whatever status came with it", () => {
  for (const [code, key] of Object.entries(ERRORS.byCode)) {
    assert.ok(SENTENCES[key], `${code} points at a sentence`);
    for (const status of [400, 401, 403, 404, 409, 500, 502, 503, 0])
      assert.equal(
        friendly({ status, code }),
        SENTENCES[key],
        `${code} at ${status}`,
      );
  }
  for (const [code, text] of Object.entries(RUN.errors)) {
    if (BY_CODE[code]) continue;
    assert.equal(friendly({ status: 500, code }), text, `RUN.errors.${code}`);
  }
  for (const [code, text] of Object.entries(CONNECT.errors)) {
    if (BY_CODE[code] || RUN_ERRORS[code]) continue;
    assert.equal(
      friendly({ status: 500, code }),
      text,
      `CONNECT.errors.${code}`,
    );
  }
});

test("by status when the code is unknown or absent; offline when nothing answered; ONE generic line for the rest", () => {
  const want = {
    0: "offline",
    400: "rejected",
    401: "signedOut",
    403: "noAccess",
    404: "notFound",
    409: "changed",
    413: "tooBig",
    422: "rejected",
    429: "tooMany",
    500: "down",
    502: "down",
    503: "down",
    504: "down",
  };
  for (const [status, key] of Object.entries(want)) {
    assert.equal(
      friendly({ status: Number(status), code: "something_new" }),
      SENTENCES[key],
      status,
    );
    assert.equal(friendly({ status: Number(status) }), SENTENCES[key], status);
  }
  assert.equal(friendly(new TypeError("Failed to fetch")), ERRORS.offline);
  for (const odd of [
    null,
    undefined,
    {},
    new Error("boom"),
    "a string",
    { status: 418 },
    { code: "weird_code" },
    { status: "x", code: 5 },
  ]) {
    assert.equal(friendly(odd), ERRORS.generic, JSON.stringify(odd));
  }
});

test("whatever a failure carries, the sentence never echoes the server's own text, a code or a status", () => {
  for (const e of [
    { status: 502, code: "bad_gateway", message: "HTTP 502 Bad Gateway" },
    { status: 500, message: "TypeError: x is undefined\n at stack" },
    { code: "sqlite_busy", message: "database is locked" },
  ]) {
    const text = friendly(e);
    assert.ok(!RAW.test(text) && !text.includes(e.message || "\0"), text);
  }
});
