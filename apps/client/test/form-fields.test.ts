// test/form-fields.test.ts -- what was typed becomes what the asker asked for, or says what is missing.

import test from "node:test";
import assert from "node:assert/strict";

import type { FormField } from "../src/api/answers.ts";
import { contentOf, startValues } from "../src/app/form-fields.ts";

const field = (
  name: string,
  kind: FormField["kind"],
  over: Partial<FormField> = {},
): FormField => ({
  name,
  label: name.toUpperCase(),
  hint: "",
  kind,
  required: false,
  ...over,
});
const sizes = [
  { value: 1, label: "one" },
  { value: 2, label: "two" },
];

test("a form starts from what the asker suggests, a choice held by its place", () => {
  const fields = [
    field("a", "text", { value: "x" }),
    field("n", "number", { value: 3 }),
    field("y", "yesno", { value: true }),
    field("c", "choice", { options: sizes, value: 2 }),
    field("m", "choices", { options: sizes, value: [1, 2] }),
    field("s", "secret"),
  ];
  assert.deepEqual(startValues(fields), {
    a: "x",
    n: "3",
    y: true,
    c: "1",
    m: ["0", "1"],
    s: "",
  });
  assert.deepEqual(contentOf(fields, startValues(fields)), {
    content: { a: "x", n: 3, y: true, c: 2, m: [1, 2] },
  });
});

test("what is empty is left out, unless it is needed", () => {
  const all = [
    field("a", "text"),
    field("n", "integer"),
    field("y", "yesno"),
    field("c", "choice", { options: sizes }),
    field("m", "choices", { options: sizes }),
  ];
  assert.deepEqual(contentOf(all, startValues(all)), { content: {} });
  assert.deepEqual(
    contentOf([field("token", "secret", { required: true })], { token: " " }),
    { error: "TOKEN is needed." },
  );
  assert.deepEqual(
    contentOf([field("c", "choice", { options: sizes, required: true })], {
      c: "",
    }),
    { error: "C is needed." },
  );
  assert.deepEqual(
    contentOf([field("y", "yesno", { required: true })], { y: false }),
    { content: { y: false } },
  );
});

test("a suggestion turned off is said, and a number is one", () => {
  assert.deepEqual(
    contentOf([field("y", "yesno", { value: true })], { y: false }),
    { content: { y: false } },
  );
  assert.deepEqual(contentOf([field("n", "integer")], { n: "1.5" }), {
    error: "N is a number.",
  });
  assert.deepEqual(contentOf([field("n", "number")], { n: "1.5" }), {
    content: { n: 1.5 },
  });
});

test("a secret goes as it was typed", () => {
  assert.deepEqual(
    contentOf([field("s", "secret", { required: true })], { s: " a b " }),
    { content: { s: " a b " } },
  );
});
