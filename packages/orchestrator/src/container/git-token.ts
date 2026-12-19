import { sharedMasker } from "../providers/secrets/mask.js";
import type { HostSpec } from "../schema/host.js";

/**
 * The git token of a host with no gateway (an agent's sandbox, a CI runner).
 *
 * A pod's git credential has ONE source per host, never two:
 *   - a host with a `gateway:` block: the broker's own short-lived exchange (`broker.ts`), one
 *     installation token per git operation; no token is ever handed to the engine;
 *   - a host with none: the token the host spec's `git.tokenEnv` NAMES, which the platform the
 *     engine runs on sets through its own secret mechanism (a sandbox's environment secret, a CI
 *     secret). The engine reads it at each provision and writes it into one 0600 file per dev
 *     container on the host, mounted read-only at GIT_TOKEN_PATH (`pod/build.ts`); the entrypoint
 *     hands it to the git credential helper. It is never an argument, an environment value of a
 *     container, a line of the compose file, a log line (it joins the masker here) or a value in
 *     the state store, and no message names more of it than the variable's name.
 *
 * Absent `git:` with no gateway: pods hold no git credential and clone public repositories only.
 */

/** GitHub's tokens are printable ASCII with no space; a value that is not one is refused, never trimmed into one. */
const TOKEN = /^[\x21-\x7e]{20,1024}$/;

export function podGitToken(
  spec: Pick<HostSpec, "id" | "git" | "gateway">,
  env: NodeJS.ProcessEnv,
): string | undefined {
  const name = spec.git?.tokenEnv;
  if (!name) return undefined;
  // The schema refuses both; a spec built in code is held to the same rule.
  if (spec.gateway)
    throw new Error(
      `host ${spec.id}: \`git.tokenEnv\` is for a host with no gateway; its pods get their git token from the gateway's broker`,
    );
  const value = env[name];
  if (!value)
    throw new Error(
      `host ${spec.id} gives its pods the git token in \`${name}\`, and \`${name}\` is not set where the engine runs: set it through the platform's own secret mechanism (an agent sandbox's environment secret, a CI secret), never in a file of the repository or a conversation`,
    );
  if (!TOKEN.test(value))
    throw new Error(
      `\`${name}\` does not hold one git token (20 to 1024 printable characters, no space or line break); nothing was written`,
    );
  sharedMasker.add([value]);
  return value;
}
