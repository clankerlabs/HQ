#!/usr/bin/env node
// A fake `machine.exec` program for the tests: protocol version 1, JSON over stdio.
//
// Its inventory is a JSON file named by `config.state` ({ machines: [{ identity, address }] }); every request it
// receives is appended to `config.log` (one JSON line each, with the environment it was run with). `config.fault`
// is `{ <operation>: <mode> }` and makes that one operation misbehave in the way a real program might.
import * as fs from "node:fs";

const raw = fs.readFileSync(0, "utf8");
const request = JSON.parse(raw);
const { operation, config } = request;
type Identity = { hostId: string; name: string; cloudId: string };
type Machine = { identity: Identity; address: string };
type Inventory = { machines: Machine[] };
const answer = (o: object) =>
  process.stdout.write(`${JSON.stringify({ protocolVersion: 1, ...o })}\n`);
const fail = (message: string, code = 1): never => {
  process.stdout.write(`${JSON.stringify({ error: message })}\n`);
  process.exit(code);
};

if (config.log)
  fs.appendFileSync(
    config.log,
    `${JSON.stringify({ request, env: process.env, cwd: process.cwd() })}\n`,
  );

const read = (): Inventory =>
  fs.existsSync(config.state)
    ? JSON.parse(fs.readFileSync(config.state, "utf8"))
    : { machines: [] };
const write = (s: Inventory) =>
  fs.writeFileSync(config.state, JSON.stringify(s));
const same = (a: Identity | undefined, b: Identity | undefined) =>
  a &&
  b &&
  a.hostId === b.hostId &&
  a.name === b.name &&
  a.cloudId === b.cloudId;
const view = (m: Machine, created?: boolean) => ({
  identity: m.identity,
  ssh: { address: m.address },
  ...(created ? { created: true } : {}),
});

const fault = config.fault?.[operation];
if (fault === "badjson") {
  process.stdout.write("this is not json\n");
  process.exit(0);
}
if (fault === "exit") {
  process.stderr.write(
    `cannot reach the account ${process.env.FAKE_TOKEN ?? ""}\n`,
  );
  process.exit(3);
}
if (fault === "hang") setTimeout(() => {}, 60_000);
else if (fault === "version") answerWith({ protocolVersion: 2 });
else if (fault === "flood") {
  // No `process.exit`: it would cut a pipe's pending write short.
  process.stdout.write("x".repeat(2 * 1024 * 1024));
} else main();

function answerWith(o: object) {
  process.stdout.write(`${JSON.stringify(o)}\n`);
}

function main() {
  const state = read();
  const mine = () =>
    state.machines.find((m) => m.identity.hostId === request.host.id);
  switch (operation) {
    case "doctor": {
      process.stderr.write(
        `doctor token=${process.env.FAKE_TOKEN ?? "none"}\n`,
      );
      answer({ message: "fake provider ready" });
      break;
    }
    case "acquire": {
      let m = mine();
      let created = false;
      if (!m) {
        m = {
          identity: {
            hostId: request.desired.hostId,
            name: request.desired.name,
            cloudId: `fake-${state.machines.length + 1}`,
          },
          address: config.address ?? "198.51.100.7",
        };
        state.machines.push(m);
        write(state);
        created = true;
      }
      if (fault === "otherhost")
        m = { ...m, identity: { ...m.identity, hostId: "someone-else" } };
      answer({ machine: view(m, created) });
      break;
    }
    case "resolve": {
      const m = mine();
      answer({ machine: m ? view(m) : null });
      break;
    }
    case "list": {
      if (fault === "nonarray") answer({ machines: null });
      else if (fault === "missing") answer({});
      else answer({ machines: state.machines.map((m) => view(m)) });
      break;
    }
    case "release": {
      const given = request.identity;
      const held = state.machines.find((m) => same(m.identity, given));
      if (!held)
        fail(
          `refusing: no machine is held under ${JSON.stringify(given)}; a release names the full identity`,
        );
      state.machines = state.machines.filter((m) => m !== held);
      if (fault !== "noop") write(state);
      answer({
        released: true,
        identity: fault === "echo" ? { ...given, cloudId: "other" } : given,
      });
      break;
    }
    default:
      fail(`unknown operation ${operation}`);
  }
}
