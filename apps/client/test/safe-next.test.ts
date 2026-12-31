// Where the sign-in may send a person back to: a path of THIS origin and nothing else. A value that
// the browser would read as another address (`//host`, `/\host`, a tab or newline it strips away)
// is an open redirect that starts from a link on our own login page.
import test from "node:test";
import assert from "node:assert/strict";

import { safeNext } from "../src/session/safe-next.ts";

test('a path of this origin is kept, the login page and anything else is "/"', () => {
  for (const ok of ["/", "/boards/dev", "/boards/dev?x=1#top", "/c/abc123"])
    assert.equal(safeNext(ok), ok);
  for (const bad of [
    undefined,
    null,
    "",
    "boards/dev",
    "https://evil.example/x",
    "javascript:alert(1)",
    "/login",
    "/login?next=/",
  ])
    assert.equal(safeNext(bad), "/", String(bad));
});

test('a second slash, a backslash or a control character makes it another address: "/"', () => {
  for (const bad of [
    "//evil.example/x",
    "///evil.example",
    "/\\evil.example",
    "/\\\\evil.example",
    "/a\\b",
    "/\tevil.example",
    "/\n/evil.example",
    "/\r/evil.example",
    "/\u0000/evil",
    "/\u007f/evil",
    "/" + "a".repeat(3000),
  ])
    assert.equal(safeNext(bad), "/", JSON.stringify(bad));
  // What a query string hands over after decoding is what is checked.
  assert.equal(
    safeNext(new URLSearchParams("next=/%5Cevil.example").get("next")),
    "/",
  );
  assert.equal(
    safeNext(new URLSearchParams("next=/%09/evil.example").get("next")),
    "/",
  );
});
