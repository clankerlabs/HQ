import test from "node:test";
import assert from "node:assert/strict";
import { assertGateRedirect } from "./static-smoke-redirect.mjs";

test("auth gates accept HTTP-relative redirects without relaxing origin, route or query checks", () => {
  const base = "https://preview.example.com";
  assertGateRedirect("/login", "/login", base);
  assertGateRedirect(`${base}/login`, "/login", base);
  assertGateRedirect(
    "/login?next=%2Fc%2Fsmoke",
    "/login?next=%2Fc%2Fsmoke",
    base,
  );
  for (const actual of [
    null,
    "https://other.example.com/login",
    "/other",
    "/login?next=wrong",
  ]) {
    assert.throws(() => assertGateRedirect(actual, "/login", base));
  }
});
