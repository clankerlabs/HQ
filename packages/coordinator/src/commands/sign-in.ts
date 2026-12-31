// `hq login`, `logout` and `whoami`: a person signs this machine in to a gateway with GitHub.
import { createClient } from "../client/client.ts";
import {
  listSignIns,
  saveCredential,
  savedCredential,
} from "../client/credentials.ts";
import { messageOf } from "../client/errors.ts";
import { cleartextProblem, originOf } from "../client/gateways.ts";
import {
  githubBase,
  githubDeviceFlow,
  scopeProblem,
} from "../client/github-sign-in.ts";
import { UsageError, textOption } from "./table.ts";
import { CommandError, type Command, type Handler } from "./context.ts";
import { plain, print, printAll } from "./console.ts";

/** The GitHub the person names, else github.com. */
function namedGithub({ flags, verb }: Command): string {
  try {
    return githubBase(textOption(flags, "github-host"));
  } catch (e) {
    throw new UsageError(messageOf(e), verb);
  }
}

export const login: Handler = async (command) => {
  const { client, options, flags, log } = command;
  // The GitHub token is posted to the gateway: never over plain http to another machine.
  const insecure = cleartextProblem(options.server);
  if (insecure) throw new CommandError(insecure);
  const githubUrl = namedGithub(command);
  const { mode, github } = await client.authConfig();
  if (mode !== "github") {
    log("this server runs without sign-in (open mode); nothing to do");
    return print({ mode: "open" });
  }
  if (!github?.client_id)
    throw new CommandError(
      "this server has no GitHub app for device sign-in: its operator sets gatewayGithubClientId",
    );
  // The gateway says which GitHub it signs in through; this client talks to github.com unless the person names another.
  const expected = originOf(github.url) ?? "https://github.com";
  if (!flags["github-host"] && expected !== githubUrl)
    throw new CommandError(
      `this gateway signs in through ${expected}, not github.com: if you trust it, say so with \`hq login --github-host ${new URL(expected).host}\``,
    );
  const { scope } = github;
  const tooWide = scopeProblem(scope);
  if (tooWide) throw new CommandError(tooWide);
  log(
    scope
      ? `the gateway asks ${githubUrl} for the scope ${scope}`
      : `the gateway asks ${githubUrl} for no scope (your public identity only)`,
  );
  const githubToken = await githubDeviceFlow({
    clientId: github.client_id,
    githubUrl,
    scope,
    // Said to a quiet command too: nothing goes on without it.
    onCode: (code, page) =>
      console.error(
        `hq: open ${plain(page)} and enter the code ${plain(code)}`,
      ),
  });
  const minted = await client.exchangeGithubToken(githubToken);
  const { agent, expires_at } = minted;
  saveCredential(options.server, {
    token: minted.token,
    token_id: minted.id,
    login: minted.login,
    agent,
    expires_at,
  });
  log(`signed in to ${options.server} as ${minted.login}`);
  print({ login: minted.login, agent, expires_at });
};

export const logout: Handler = async ({ options, log }) => {
  const saved = savedCredential(options.server);
  if (saved) {
    try {
      const { token, token_id = "" } = saved;
      await createClient({ ...options, token }).revokeToken(token_id);
    } catch (e) {
      log(
        `could not revoke the token on the server (${messageOf(e)}); removing it here anyway`,
      );
    }
    saveCredential(options.server, null);
  }
  print({ ok: true, signed_in: false });
};

export const whoami: Handler = async ({ client, flags }) => {
  // Every gateway this machine is signed in to, and whether each still knows it.
  if (flags.all) return printAll(await listSignIns());
  const { mode } = await client.authConfig();
  print(
    mode === "github"
      ? await client.whoami()
      : { mode: "open", agent: await client.agentId() },
  );
};
