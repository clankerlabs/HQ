import test from "node:test";
import assert from "node:assert/strict";

import { rowsOf } from "../src/connectors/connect.ts";
import { RUN } from "../src/copy/index.ts";
import {
  fieldsOf,
  kindOf,
  buildInput,
  errorText,
  connectNeed,
  integrationsOf,
  workflowKey,
} from "../src/composer/run-workflow.ts";

const WORKFLOW = {
  name: "pr-review",
  input: {
    fields: [
      {
        name: "url",
        type: "string",
        description: "The pull request",
        required: true,
      },
      { name: "depth", type: "number", description: "", required: false },
      { name: "deep", type: "boolean", description: "", required: false },
      { name: "labels", type: "array", description: "", required: false },
    ],
  },
};

test("fields: the summary read as is, none for a workflow without input or junk; the control follows the type (a lone text field is an area)", () => {
  assert.equal(fieldsOf(WORKFLOW).length, 4);
  const nightly = { name: "nightly", input: null };
  assert.deepEqual(fieldsOf(nightly), []);
  assert.deepEqual(fieldsOf(null), []);
  assert.deepEqual(
    fieldsOf({ input: { fields: [null, { name: "" }, "x"] } }),
    [],
  );
  assert.equal(kindOf({ type: "string" }, 1), "area");
  assert.equal(kindOf({ type: "string" }, 3), "text");
  assert.equal(kindOf({ type: "boolean" }, 1), "boolean");
  assert.equal(kindOf({ type: "array" }, 4), "area");
  assert.equal(kindOf({ type: "number" }, 1), "text");
});

test("buildInput: typed values become the input object; an empty optional field is left out, an empty required one is refused; numbers and JSON are checked", () => {
  const f = fieldsOf(WORKFLOW);
  assert.deepEqual(
    buildInput(f, {
      url: " https://x/pull/1 ",
      depth: "3",
      deep: "yes",
      labels: '["a","b"]',
    }),
    {
      input: {
        url: "https://x/pull/1",
        depth: 3,
        deep: true,
        labels: ["a", "b"],
      },
    },
  );
  assert.deepEqual(buildInput(f, { url: "u" }), { input: { url: "u" } });
  assert.deepEqual(buildInput(f, { url: "  " }), {
    error: RUN.required("url"),
  });
  assert.deepEqual(buildInput(f, { url: "u", depth: "many" }), {
    error: RUN.badNumber("depth"),
  });
  assert.deepEqual(buildInput(f, { url: "u", labels: "[" }), {
    error: RUN.badJson("labels"),
  });
  assert.deepEqual(buildInput(f, { url: "u", deep: true }), {
    input: { url: "u", deep: true },
  });
  assert.deepEqual(buildInput([], {}), { input: {} });
});

test("errors: gateway codes have their own sentences; anything else says what it was; connect and reconnect are told apart", () => {
  assert.equal(
    errorText({ code: "access_required" }, "Acme Agents", "agents.example"),
    "Your team does not have Acme Agents access yet. Request it from agents.example.",
  );
  assert.equal(
    errorText({ code: "access_required" }, "Acme Agents"),
    "Your team does not have Acme Agents access yet. Ask whoever runs your team.",
    "no host: ask whoever runs the team",
  );
  assert.equal(
    errorText({ code: "access_required" }),
    RUN.errors.access_required,
    "plain when the connection has no name",
  );
  assert.equal(
    connectNeed({ code: "access_required" }),
    null,
    "connecting again cannot help",
  );
  // A refusal never repeats the service's own words.
  for (const text of Object.values(RUN.errors))
    assert.ok(!/subscription|credit|plan|billing/i.test(text), text);
  assert.equal(errorText({ code: "weird", message: "boom" }), RUN.errorOther);
  assert.equal(connectNeed({ code: "not_connected" }), "connect");
  assert.equal(connectNeed({ code: "scope_missing" }), "reconnect");
  assert.equal(connectNeed({ code: "rate_limited" }), null);
  assert.equal(connectNeed(null), null);
});

test("the action is offered for every integration of the team, connected or not, and for nothing else", () => {
  const rows = rowsOf({
    servers: [
      {
        name: "keys",
        label: "Tools",
        service: "Tools",
        purpose: "agents",
        connected: true,
      },
      {
        name: "tools",
        label: "Tools",
        service: "Tools",
        purpose: "app",
        connected: false,
      },
      {
        name: "more",
        label: "More",
        service: "More",
        purpose: "app",
        connected: true,
      },
    ],
  });
  assert.deepEqual(
    integrationsOf(rows).map((r) => r.name),
    ["tools", "more"],
  );
  assert.deepEqual(integrationsOf([]), []);
});

test("two apps with a workflow of the same name are two workflows", () => {
  assert.notEqual(
    workflowKey({ app: "a", name: "nightly" }),
    workflowKey({ app: "b", name: "nightly" }),
  );
  assert.equal(
    workflowKey({ app: "a", name: "nightly" }),
    workflowKey({ app: "a", name: "nightly" }),
  );
});
