// The commands of a workspace and its gateway: tokens, incoming hooks, and the `pod` group (repositories in sync,
// heads, peers and events), which a pod's image runs.
import { GatewayError } from "../client/http.ts";
import { textOption } from "./table.ts";
import { CommandError, countOption, type Handler } from "./context.ts";
import { print, printAll } from "./console.ts";
import { SyncDaemon } from "../repositories/sync-daemon.ts";

const FOLLOW_WAIT_MS = 25_000;

export const createToken: Handler = async (command) => {
  const { client, flags } = command;
  const name = textOption(flags, "name") ?? "";
  print(await client.agentToken(name, countOption(command, "ttl-days", 0, 1)));
};

export const listTokens: Handler = async ({ client }) =>
  printAll(await client.listTokens());

export const revokeToken: Handler = async ({
  client,
  flags,
  args,
  options,
}) => {
  if (!flags.all) return print(await client.revokeToken(args[0]!));
  if (options.role === "agent")
    throw new CommandError(
      "hq token revoke --all is a person's: an agent's tool does not end its siblings' tokens",
    );
  print(await client.revokeAgentTokens());
};

export const createHook: Handler = async ({ client, flags, args }) =>
  print(
    await client.createHook({
      channel: args[0]!,
      name: textOption(flags, "name") ?? "",
    }),
  );

export const listHooks: Handler = async ({ client }) =>
  printAll((await client.listHooks()).hooks);

export const revokeHook: Handler = async ({ client, args }) =>
  print(await client.revokeHook(args[0]!));

export const showStatus: Handler = async ({ client, flags }) => {
  if (flags.json) {
    console.log(JSON.stringify(await client.state(), null, 2));
    return;
  }
  try {
    process.stdout.write(await client.summary());
  } catch (e) {
    if (e instanceof GatewayError)
      throw new CommandError(`GET /summary -> ${e.status}`);
    throw e;
  }
};

export const addRepository: Handler = async ({ client, args }) => {
  const [name, url, branch = "main"] = args;
  print(await client.addRepo(name!, url!, branch));
};

export const removeRepository: Handler = async ({ client, args }) =>
  print(await client.removeRepo(args[0]!));

export const syncRepositories: Handler = async (command) => {
  const { client, flags, log } = command;
  const intervalS = countOption(command, "interval", 30, 5);
  if (!flags.once) return new SyncDaemon(client, log).run(intervalS);
  const report = await client.syncOnce();
  print(report);
  const isBad = Object.values(report).some(({ status }) =>
    ["error", "diverged", "blocked"].includes(status),
  );
  return isBad ? 1 : 0;
};

export const publishHeads: Handler = async ({ client, flags, args }) =>
  printAll(await client.publish(args, { force: !!flags.force }));

export const listPeers: Handler = async ({ client, flags }) =>
  print(await client.peers(textOption(flags, "repo") ?? ""));

export const listEvents: Handler = async (command) => {
  const { client, flags } = command;
  let since = countOption(command, "since", 0);
  do {
    const { events, seq } = await client.events({
      since,
      wait: flags.follow ? FOLLOW_WAIT_MS : 0,
    });
    printAll(events);
    since = seq;
  } while (flags.follow);
};

export const leaveWorkspace: Handler = async ({ client }) =>
  print(await client.leave());
