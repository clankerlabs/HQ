// A site an agent asks for, read out of its answer (src/connectors/address.ts).
import test from "node:test";
import assert from "node:assert/strict";

import { addressIn } from "../src/connectors/address.ts";

const block = (o: unknown) => `\`\`\`address\n${JSON.stringify(o)}\n\`\`\``;

test("the block is a question, and the words around it stay", () => {
  assert.deepEqual(
    addressIn(
      `The rest is done.\n\n${block({ host: "API.Stripe.com", why: "To run the payment tests." })}`,
    ),
    {
      said: "The rest is done.",
      proposal: { host: "api.stripe.com", why: "To run the payment tests." },
    },
  );
});

test("what is no whole name of a site is no question, and stays as it is written", () => {
  for (const host of ["*.stripe.com", "stripe", "10.0.0.1", "a.com/x", "", 7]) {
    const answer = block({ host, why: "" });
    assert.deepEqual(addressIn(answer), { said: answer, proposal: null });
  }
});
