// The form an outside system asks for, as the app's short list of fields (src/shared/fields.ts).
import { test } from "node:test";
import assert from "node:assert/strict";
import { fieldsOf } from "../src/shared/fields.ts";

const one = (def: object, over = {}) =>
  fieldsOf({ properties: { a: def }, ...over });

test("each kind of field, with its words on one line and what is suggested for it", () => {
  const field = (over: object) => [
    { name: "a", label: "a", hint: "", kind: "text", required: false, ...over },
  ];
  assert.deepEqual(
    one({ type: "string", title: "A\nname", description: "why", default: "x" }),
    field({ label: "A name", hint: "why", value: "x" }),
  );
  for (const [type, kind] of [
    ["number", "number"],
    ["integer", "integer"],
    ["boolean", "yesno"],
  ])
    assert.deepEqual(one({ type }), field({ kind }));
  const options = [
    { value: 1, label: "One" },
    { value: 2, label: "2" },
  ];
  assert.deepEqual(
    one({ enum: [1, 2], enumNames: ["One"] }),
    field({ kind: "choice", options }),
  );
  assert.deepEqual(
    one({ oneOf: [{ const: 1, title: "One" }, { const: 2 }] }),
    field({ kind: "choice", options }),
  );
  assert.deepEqual(
    one({ type: "array", items: { enum: [1, 2], enumNames: ["One"] } }),
    field({ kind: "choices", options }),
  );
  assert.deepEqual(
    one(
      { anyOf: [{ type: "integer" }, { type: "null" }], title: "Port" },
      { required: ["a"] },
    ),
    field({ label: "Port", kind: "integer", required: true }),
  );
  assert.deepEqual(fieldsOf({ properties: {} }), []);
});

test("a secret is a hidden field, and nothing suggested for it is passed on", () => {
  assert.deepEqual(
    fieldsOf(
      { properties: { a: { type: "string", default: "x" } } },
      () => true,
    ),
    [{ name: "a", label: "a", hint: "", kind: "secret", required: false }],
  );
});

test("a form with one field that cannot be drawn is not drawn at all", () => {
  for (const def of [
    { type: "object" },
    { type: "array", items: { type: "string" } },
    { oneOf: [{ type: "string" }, { type: "number" }] },
    {},
    null,
  ])
    assert.equal(one(def!), null, JSON.stringify(def));
  for (const schema of [
    null,
    [],
    {},
    { properties: [] },
    {
      properties: Object.fromEntries(
        Array.from({ length: 41 }, (_, i) => [`f${i}`, { type: "string" }]),
      ),
    },
  ])
    assert.equal(fieldsOf(schema), null);
});
