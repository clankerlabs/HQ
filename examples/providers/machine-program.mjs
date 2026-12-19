#!/usr/bin/env node
/**
 * A machine program of your own: what `machine.provider: exec` points at
 * (examples/.hq/hosts/exec.yml).
 *
 * The engine runs it once per operation, writes ONE JSON request to its standard input and
 * reads ONE JSON answer from its standard output (stderr is for the person running the verb).
 * Five operations, protocol version 1 (docs/hosts.md#a-machine-a-program-hands-over):
 *
 *   doctor    can this program reach what it manages? Read-only, never creates or bills anything.
 *   acquire   this host's machine, made if there is none. Asked twice, it answers with the SAME machine.
 *   resolve   this host's machine as it is now, or `null` when there is none.
 *   release   remove the machine named by the request's FULL identity; refuse any other.
 *   list      every machine this program holds, as an array.
 *
 * This one lends a server out of a pool you already run (`config.pool`: addresses of servers
 * with sshd, Ubuntu 24.04, and a login that `config` says the engine may use) and keeps who
 * holds which in a file (`config.lease`). A program that makes a machine on a cloud has the same
 * five answers; only what `acquire` and `release` do in between changes. It must make the
 * public key of the request accepted for the login of the request: here that is the pool's job,
 * and the example says so rather than pretending to install it.
 */
import { readFileSync, writeFileSync } from "node:fs";

const read = async () => {
  let text = "";
  for await (const chunk of process.stdin) text += chunk;
  return JSON.parse(text);
};
const answer = (body) =>
  process.stdout.write(JSON.stringify({ protocolVersion: 1, ...body }));
const fail = (message) => {
  process.stdout.write(JSON.stringify({ error: message }));
  process.exit(1);
};

const request = await read();
const { operation, host, config } = request;
if (request.protocolVersion !== 1)
  fail("this program speaks protocol version 1");
if (!Array.isArray(config.pool) || typeof config.lease !== "string")
  fail("config needs `pool` (a list of addresses) and `lease` (a file)");

const leases = () => {
  try {
    return JSON.parse(readFileSync(config.lease, "utf8"));
  } catch {
    return {};
  }
};
const identityOf = (address, lease) => ({
  hostId: lease.hostId,
  name: lease.name,
  cloudId: `pool/${address}`,
});
const machine = (address, lease, created) => ({
  identity: identityOf(address, lease),
  ssh: { address },
  ...(created ? { created: true } : {}),
});
const mineOf = (held) =>
  Object.entries(held).find(([, lease]) => lease.hostId === host.id);

switch (operation) {
  case "doctor":
    answer({ message: `${config.pool.length} server(s) in the pool` });
    break;
  case "acquire": {
    const held = leases();
    const mine = mineOf(held);
    if (mine) {
      answer({ machine: machine(mine[0], mine[1], false) });
      break;
    }
    const free = config.pool.find((address) => !held[address]);
    if (!free) fail("the pool has no free server");
    const lease = { hostId: host.id, name: request.desired.name };
    writeFileSync(config.lease, JSON.stringify({ ...held, [free]: lease }));
    // `request.desired.ssh.publicKey` must be accepted for `request.desired.ssh.user` on it.
    answer({ machine: machine(free, lease, true) });
    break;
  }
  case "resolve": {
    const mine = mineOf(leases());
    answer({ machine: mine ? machine(mine[0], mine[1], false) : null });
    break;
  }
  case "release": {
    const { identity } = request;
    const address = identity.cloudId.replace(/^pool\//, "");
    const held = leases();
    const mine = held[address] && identityOf(address, held[address]);
    if (
      !mine ||
      ["hostId", "name", "cloudId"].some((key) => identity[key] !== mine[key])
    )
      fail(
        `${identity.cloudId} is not held under the identity the request names`,
      );
    delete held[address];
    writeFileSync(config.lease, JSON.stringify(held));
    answer({ released: true, identity });
    break;
  }
  case "list":
    answer({
      machines: Object.entries(leases()).map(([address, lease]) =>
        machine(address, lease, false),
      ),
    });
    break;
  default:
    fail(`unknown operation ${operation}`);
}
