// test/client-file.test.ts -- the file with an app's id and secret: what is taken, and what is said of any other.

import test from "node:test";
import assert from "node:assert/strict";

import { clientOf } from "../src/connectors/client-file.ts";
import { CONNECTORS } from "../src/copy/index.ts";

const HERE = "https://api.example/tools/callback";
const web = {
  client_id: "cid",
  client_secret: "made-up",
  redirect_uris: ["https://other.example", HERE],
};

test("the file of a web app is read, with the address people come back to checked", () => {
  assert.deepEqual(clientOf(JSON.stringify({ web }), HERE), {
    clientId: "cid",
    clientSecret: "made-up",
  });
  for (const redirect_uris of [undefined, [], ["https://other.example"]])
    assert.deepEqual(
      clientOf(JSON.stringify({ web: { ...web, redirect_uris } }), HERE),
      { error: CONNECTORS.fileNoAddress },
    );
});

test("any other file is said to be one", () => {
  assert.deepEqual(clientOf(JSON.stringify({ installed: web }), HERE), {
    error: CONNECTORS.fileNotWeb,
  });
  for (const file of [
    "",
    "x",
    "[]",
    "null",
    "{}",
    '{"web":[]}',
    JSON.stringify({ web: { ...web, client_secret: "" } }),
  ])
    assert.deepEqual(
      clientOf(file, HERE),
      { error: CONNECTORS.fileOther },
      file,
    );
});
