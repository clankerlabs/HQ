// The door of the tools server (src/server/tools-door.ts), with a real named pipe and a real reader: what the server's start
// command gets, when, and what is kept of its data before another version runs on it.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import {
  keepBefore,
  ownNetworks,
  runDoor,
  toolsCredentials,
} from "../src/server/tools-door.ts";

import { standIn, tempDir, waitFor } from "@clankerlabs/common/testing";

const SECRET = "ab".repeat(32);
const made: string[] = [];
after(() => made.forEach((d) => rmSync(d, { recursive: true, force: true })));
function folders() {
  const root = tempDir("tools-door-");
  made.push(root);
  const at = Object.fromEntries(
    ["dir", "data", "previous"].map((n) => [n, path.join(root, n)]),
  );
  Object.values(at).forEach((d) => mkdirSync(d));
  return at;
}
/** The server's start command up to its start: what it read, or null while it is still held. */
function starting(dir?: string) {
  const s = {
    got: null as string | null,
    text: undefined as string | undefined,
  };
  spawn("cat", [path.join(dir!, "open")])
    .on("close", () => (s.got = s.text ?? null))
    .stdout.on("data", (d) => (s.text = (s.text ?? "") + d));
  return s;
}

test("the server is held until the sign-in answers, then gets its credentials; every later start does too", async () => {
  const at = folders();
  const stop = new AbortController();
  const lines: string[] = [];
  let up = false;
  let asked = 0;
  const done = runDoor(
    standIn({
      ...at,
      version: "v1",
      discovery: "https://api.test/sign-in",
      secret: SECRET,
      networks: ["172.18.0.0/16"],
      log: (l: string) => lines.push(l),
      every: 5,
      signal: stop.signal,
      answers: async () => (asked++, up),
    }),
  );
  await waitFor(() => existsSync(path.join(at.dir!, "open")));
  assert.equal(asked, 0, "nothing is asked while nobody is starting");
  const first = starting(at.dir);
  await waitFor(() => asked > 3);
  assert.equal(first.got, null);
  up = true;
  await waitFor(() => first.got);
  assert.equal(first.got, toolsCredentials(SECRET, ["172.18.0.0/16"]));
  const again = starting(at.dir);
  await waitFor(() => again.got);
  assert.equal(again.got, first.got);
  assert.ok(!lines.join().includes(SECRET));
  stop.abort();
  await done;
});

test("each credential is its own, and the gateway proves the client with the secret itself", () => {
  const values = [
    ...toolsCredentials(SECRET, ["10.0.0.0/8", "172.18.0.0/16"]).matchAll(
      /^export (\w+)='(.*)'$/gm,
    ),
  ].map((m) => [m[1], m[2]]);
  assert.deepEqual(
    values.map(([k]) => k),
    [
      "BETTER_AUTH_SECRET",
      "EXECUTOR_ENCRYPTION_KEY",
      "SSO_CLIENT_SECRET",
      "EXECUTOR_TRUSTED_PROXIES",
    ],
  );
  assert.equal(new Set(values.map(([, v]) => v)).size, 4);
  assert.equal(values[2]![1], SECRET);
  assert.equal(values[3]![1], "10.0.0.0/8,172.18.0.0/16");
});

test("its own networks, without the loopback", () => {
  const v4 = (cidr: string, internal = false) => ({
    address: cidr.split("/")[0],
    cidr,
    internal,
    family: "IPv4",
  });
  assert.deepEqual(
    ownNetworks({
      lo: [standIn(v4("127.0.0.1/8", true))],
      eth0: [
        standIn(v4("172.18.5.9/16")),
        standIn(v4("10.1.2.77/26")),
        standIn({ family: "IPv6", address: "fe80::1", internal: false }),
      ],
    }),
    ["172.18.0.0/16", "10.1.2.64/26"],
  );
});

test("the data is kept before another version runs on it, once, and going back never replaces that copy", () => {
  const { data, previous } = folders();
  const copy = () => readFileSync(path.join(previous!, "data", "db"), "utf8");
  const file = (text: string) => writeFileSync(path.join(data!, "db"), text);
  assert.equal(keepBefore("v1", data!, previous!), null);
  file("one");
  assert.equal(keepBefore("v1", data!, previous!), null);
  assert.equal(existsSync(path.join(previous!, "data")), false);
  assert.match(keepBefore("v2", data!, previous!)!, /as it was on v1/);
  assert.equal(copy(), "one");
  file("two");
  assert.match(keepBefore("v1", data!, previous!)!, /already run on v2/);
  assert.equal(copy(), "one");
  assert.match(keepBefore("v3", data!, previous!)!, /as it was on v1/);
  assert.equal(copy(), "two");
});

test("a copy that cannot be made opens nothing", async () => {
  const at = folders();
  keepBefore("v1", at.data!, at.previous!);
  const stop = new AbortController();
  const lines: string[] = [];
  rmSync(at.data!, { recursive: true });
  const done = runDoor(
    standIn({
      ...at,
      version: "v2",
      discovery: "x",
      secret: SECRET,
      log: (l: string) => lines.push(l),
      every: 5,
      signal: stop.signal,
      answers: async () => true,
    }),
  );
  await waitFor(() => existsSync(path.join(at.dir!, "open")));
  const s = starting(at.dir);
  await waitFor(() => lines.length);
  assert.match(lines[0]!, /not opened/);
  assert.equal(s.text, undefined);
  stop.abort();
  await done;
});
