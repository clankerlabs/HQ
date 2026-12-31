// The per-target lift of declared values (a replica's own site domain or project name). The gate refuses the
// names derived from the source, and a target declares the few deployment values that are its own: exactly
// those literals pass for that target, and the same text for any other target (other values, or none) is a
// finding as before. The names are invented (`fixture-source.ts`): the source's brand domain is `initech.io`.
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { tempDir } from "@clankerlabs/common/testing";
import * as check from "../../src/replicator/lib/check.ts";
import * as deny from "../../src/replicator/lib/deny.ts";
import * as notes from "../../src/replicator/lib/notes.ts";
import type { Refusal } from "../../src/replicator/lib/notes.ts";
import { fixtureSource } from "./fixture-source.ts";

const { checkCopy } = check;
const { declaredValues } = deny;

const SITE = "hq.initech.io";
const PROJECT = "initech-pages";

const CHECK = path.join(
  import.meta.dirname,
  "..",
  "..",
  "src",
  "replicator",
  "check.ts",
);

/** A copy with the marker, a replica.json and `files`; run `body` on it and remove it. */
function withCopy<T>(
  files: Record<string, string>,
  body: (dir: string) => T,
): T {
  const dir = tempDir("cn-allow-");
  const all = {
    ".replica/source.json": JSON.stringify({ source: { tag: "v1.0.0" } }),
    "replica.json": "{}",
    ...files,
  };
  try {
    for (const [p, c] of Object.entries(all)) {
      mkdirSync(path.dirname(path.join(dir, p)), { recursive: true });
      writeFileSync(path.join(dir, p), c);
    }
    return body(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const SRC = fixtureSource();
after(() => rmSync(SRC, { recursive: true, force: true }));

/** The rule ids the gate finds in a copy of `files`, for a target that declares `allowValues`. */
const found = (files: Record<string, string>, allowValues?: string[]) =>
  withCopy(files, (dir) =>
    checkCopy(dir, { source: SRC, allowValues }).map((f) => f.id),
  );

const SITE_PAGE = { "docs/site.md": `The page is at https://${SITE}/docs\n` };

test("a declared value passes for the target that declares it", () => {
  assert.ok(found(SITE_PAGE).includes("name-domain"), "refused without it");
  assert.deepEqual(found(SITE_PAGE, [SITE]), []);
  assert.deepEqual(
    found({ "docs/p.md": `project ${PROJECT} and ${SITE}\n` }, [SITE, PROJECT]),
    [],
  );
});

test("the same text fails for any other target: other values, none, or the same copy checked again", () => {
  // Another target declares another value: this one is not its own.
  assert.ok(
    found(SITE_PAGE, ["hq.other.example"]).includes("name-domain"),
    "another target's values do not lift it",
  );
  assert.ok(found(SITE_PAGE, []).includes("name-domain"));
  // Nothing is remembered between two checks.
  assert.deepEqual(found(SITE_PAGE, [SITE]), []);
  assert.ok(found(SITE_PAGE).includes("name-domain"), "a later check is plain");
  // The lift is per target owner too: lifting the owner's name does not lift a declared literal.
  withCopy(SITE_PAGE, (dir) => {
    const ids = checkCopy(dir, { source: SRC, targetOwner: "acme" }).map(
      (f) => f.id,
    );
    assert.ok(ids.includes("name-domain"));
  });
});

test("exactly the declared literal is lifted, in any case, and nothing around it", () => {
  assert.deepEqual(
    found({ "docs/a.md": "see HQ.Initech.IO today\n" }, [SITE]),
    [],
    "any case",
  );
  // The source's own name elsewhere in the copy is still refused, beside a lifted one.
  assert.deepEqual(
    found({ "docs/a.md": `${SITE} and also api.initech.io\n` }, [SITE]),
    ["name-domain"],
  );
  // A longer word that merely ends in the literal is another text.
  assert.ok(
    found({ "docs/a.md": `x${SITE}\n` }, [SITE]).includes("name-domain"),
  );
  assert.ok(
    found({ "docs/a.md": `${SITE}x\n` }, [SITE]).includes("name-domain"),
  );
  // A declared project name lifts that name, not the organisation it starts with.
  assert.deepEqual(found({ "docs/a.md": `${PROJECT}\ninitech\n` }, [PROJECT]), [
    "name-owner",
  ]);
  // A literal that holds a source name lifts that name only inside the literal.
  assert.ok(
    found({ "src/a.ts": `// ${SITE}\nconst x = "initech.io";\n` }, [
      SITE,
    ]).includes("name-domain"),
  );
});

test("a declared value is lifted where the gate reads a file name and a hidden spelling too, and only that value", () => {
  // In a file name.
  assert.deepEqual(found({ [`docs/${PROJECT}.md`]: "fine\n" }, [PROJECT]), []);
  assert.ok(found({ [`docs/${PROJECT}.md`]: "fine\n" }).length > 0);
  // Written in base64: the declared literal decodes to itself, anything else is still found.
  const b64 = (s: string) => Buffer.from(`x ${s} y`).toString("base64");
  assert.deepEqual(found({ "docs/a.md": `blob: ${b64(SITE)}\n` }, [SITE]), []);
  assert.ok(
    found({ "docs/a.md": `blob: ${b64("api.initech.io")}\n` }, [SITE]).length >
      0,
  );
});

test("a declared value is a literal: short, spaced or non-text values are refused, never echoed", () => {
  assert.deepEqual(declaredValues([SITE, SITE, PROJECT]), [SITE, PROJECT]);
  assert.deepEqual(declaredValues(), []);
  for (const bad of [
    "",
    "abc",
    "two words",
    "tab\there",
    42,
    null,
    "x".repeat(254),
  ])
    assert.throws(
      () => declaredValues([bad]),
      (e: unknown) => {
        // The error is another realm's (Node loaded the file), so it is read by its message.
        const message = String((e as { message?: unknown }).message);
        return (
          /declared value #1/.test(message) &&
          !message.includes("two words") &&
          !message.includes("tab")
        );
      },
      String(bad),
    );
  assert.throws(() => declaredValues("not a list"), /list of literals/);
  withCopy(SITE_PAGE, (dir) =>
    assert.throws(
      () => checkCopy(dir, { source: SRC, allowValues: ["a b"] }),
      /declared value/,
    ),
  );
});

test("the release notes hold the same lift: a subject naming the declared value is kept for its target only", () => {
  const subject = `docs(docs): move the page to ${SITE}`;
  const plain: Refusal[] = notes.denyFor({ source: SRC });
  const lifted: Refusal[] = notes.denyFor({ source: SRC, allowValues: [SITE] });
  const other: Refusal[] = notes.denyFor({
    source: SRC,
    allowValues: ["hq.other.example"],
  });
  assert.equal(notes.scrubSubject(subject, plain).text, null);
  assert.equal(notes.scrubSubject(subject, lifted).text, subject);
  assert.equal(notes.scrubSubject(subject, other).text, null);
  // The same words with another of the source's names are dropped for every target.
  assert.equal(
    notes.scrubSubject("docs(docs): move the page to api.initech.io", lifted)
      .text,
    null,
  );
});

test("the command takes --allow-value, once for each literal, and refuses one without a literal", () => {
  withCopy({ "docs/p.md": `see ${SITE} and ${PROJECT}\n` }, (dir) => {
    const run = (...extra: string[]) =>
      spawnSync(process.execPath, [CHECK, dir, "--source", SRC, ...extra], {
        encoding: "utf8",
      });
    const plain = run();
    assert.equal(plain.status, 1, plain.stderr);
    assert.match(plain.stderr, /the source brand domain/);
    // One literal of two: the other is still a finding.
    const one = run("--allow-value", SITE);
    assert.equal(one.status, 1, one.stderr);
    assert.doesNotMatch(one.stderr, /the source brand domain/);
    assert.match(one.stderr, /a host, store or project name/);
    const both = run("--allow-value", SITE, "--allow-value", PROJECT);
    assert.equal(both.status, 0, both.stderr);
    assert.match(both.stdout, /static gate passed/);
    // The value is not the directory, and an unfinished flag is an error, not a lift of nothing.
    const bare = run("--allow-value");
    assert.notEqual(bare.status, 0);
    assert.match(bare.stderr, /--allow-value.*argument missing/);
    assert.doesNotMatch(bare.stderr, new RegExp(SITE.replace(/\./g, "\\.")));
  });
});
