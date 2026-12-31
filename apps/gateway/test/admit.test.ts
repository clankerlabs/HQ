// The gate's admission mode (GATEWAY_ADMIT): `any` admits push access to one gate
// repository, `all` requires it on every one, and an unanswered question is never
// a refusal.
import test from "node:test";
import assert from "node:assert/strict";
import { standIn } from "@clankerlabs/common/testing";
import { gateMode } from "../src/shared/gate.ts";
import { repoGate } from "../src/auth/github-app.ts";

const appWith = (rows: {
  [k: string]: { write: boolean; detail: string; unanswered?: boolean };
}) => ({
  access: async (repo: string) =>
    rows[repo] ?? { write: false, detail: `no access to ${repo}` },
});

test("gateMode reads `all` and treats everything else as `any`", () => {
  assert.equal(gateMode({}), "any");
  assert.equal(gateMode({ GATEWAY_ADMIT: "any" }), "any");
  assert.equal(gateMode({ GATEWAY_ADMIT: " ALL " }), "all");
  assert.equal(gateMode({ GATEWAY_ADMIT: "some" }), "any");
});

test("any: one repository with push access admits", async () => {
  const app = appWith({ "acme/b": { write: true, detail: "push" } });
  const r = await repoGate(standIn(app), ["acme/a", "acme/b"], "octo", "any");
  assert.equal(r.ok, true);
  assert.equal(
    (await repoGate(standIn(app), ["acme/a", "acme/b"], "octo")).ok,
    true,
  );
});

test("all: push access to every repository admits", async () => {
  const w = { write: true, detail: "push" };
  const app = appWith({ "acme/a": w, "acme/b": w, "acme/c": w });
  const r = await repoGate(
    standIn(app),
    ["acme/a", "acme/b", "acme/c"],
    "octo",
    "all",
  );
  assert.equal(r.ok, true);
});

test("all: a person lacking push on ANY repository is refused, even with it on 19 of 20", async () => {
  const w = { write: true, detail: "push" };
  const repos = Array.from({ length: 20 }, (_, i) => `acme/r${i}`);
  const rows = Object.fromEntries(
    repos.filter((r) => r !== "acme/r13").map((r) => [r, w]),
  );
  const r = await repoGate(standIn(appWith(rows)), repos, "octo", "all");
  assert.equal(r.ok, false);
  assert.equal(r.unanswered, false);
  assert.match(r.detail!, /acme\/r13/);
  // The same person is admitted under `any`.
  assert.equal(
    (await repoGate(standIn(appWith(rows)), repos, "octo", "any")).ok,
    true,
  );
});

test("all: an unanswered question is reported as unanswered, not as a refusal", async () => {
  const app = appWith({
    "acme/a": { write: true, detail: "push" },
    "acme/b": {
      write: false,
      unanswered: true,
      detail: "github did not answer",
    },
  });
  const r = await repoGate(standIn(app), ["acme/a", "acme/b"], "octo", "all");
  assert.deepEqual([r.ok, r.unanswered], [false, true]);
});

test("no repositories never admits", async () => {
  for (const mode of ["any", "all"] as const)
    assert.equal(
      (await repoGate(standIn(appWith({})), [], "octo", mode)).ok,
      false,
    );
});
