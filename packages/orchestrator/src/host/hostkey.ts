import { createHash } from "node:crypto";

/**
 * The host's SSH host key, recorded on first use and pinned afterwards.
 *
 * Every script the engine sends over ssh carries credentials (env files,
 * registry tokens, gateway secrets), so the connection must be to the host it
 * was meant for. The key is trusted ON FIRST USE: the first connection to a
 * host records the ed25519 key it saw in the orchestrator's own store, under the
 * name below, and every connection after that is made with
 * `StrictHostKeyChecking=yes` against a known_hosts file generated for that one
 * call (0600, removed after it). A changed key is a refusal that names the fix,
 * `orchestrator host trust --host <id>`.
 *
 * The line is filed under an ALIAS (the host id), never under an address: the
 * same host is reached on its public address on the first `host up` and on its
 * tailnet address afterwards.
 */
export const HOST_KEY_SECRET = "hostSshHostKey";

/** The one algorithm ever recorded or compared: every cloud image ships it, and one type keeps the pin unambiguous. */
export interface HostKeyLine {
  alias: string;
  type: string;
  key: string;
}

/** `<alias> ssh-ed25519 <base64>` (a trailing comment is ignored), or undefined for anything else. */
export function parseHostKeyLine(text: string): HostKeyLine | undefined {
  const m = /^(\S+) (ssh-ed25519) ([A-Za-z0-9+/]+={0,2})(?: .*)?$/.exec(
    text.trim(),
  );
  if (!m) return undefined;
  return { alias: m[1]!, type: m[2]!, key: m[3]! };
}

/** The first valid ed25519 line of a known_hosts file's text, normalised to `alias type key`. */
export function firstHostKeyLine(
  knownHosts: string,
  alias: string,
): string | undefined {
  for (const raw of knownHosts.split("\n")) {
    const p = parseHostKeyLine(raw);
    if (p && p.alias === alias) return `${p.alias} ${p.type} ${p.key}`;
  }
  return undefined;
}

/** OpenSSH's own spelling of a key's fingerprint: `SHA256:` + unpadded base64 of the SHA-256 of the key blob. */
export function keyFingerprint(key: string): string {
  const digest = createHash("sha256")
    .update(Buffer.from(key, "base64"))
    .digest("base64")
    .replace(/=+$/, "");
  return `SHA256:${digest}`;
}

/** The fingerprint of a host key line (`alias type key`). */
export function hostKeyFingerprint(line: string): string {
  const p = parseHostKeyLine(line);
  if (!p) throw new Error("not a host key line");
  return keyFingerprint(p.key);
}

/** Does ssh's own output say the host key was refused (as opposed to the host not answering)? */
export function isHostKeyRefusal(output: string): boolean {
  return /Host key verification failed|REMOTE HOST IDENTIFICATION HAS CHANGED|host key for .* has changed|No matching host key type found|Offending .* key in/i.test(
    output,
  );
}

/** The host answered with a key other than the recorded one. Never retried: waiting does not fix it. */
export class HostKeyError extends Error {
  readonly alias: string;
  readonly address: string;
  readonly recorded: string | undefined;

  constructor(alias: string, address: string, recorded: string | undefined) {
    super(
      `ssh ${address}: the host key does not match the one recorded for host \`${alias}\`${
        recorded ? ` (${hostKeyFingerprint(recorded)})` : ""
      }. Either this is not your host (a machine in the middle, or an address another machine now holds) or the host was rebuilt. Nothing was sent. If you rebuilt it on purpose, check the new key on the host (\`ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub\`) and record it with \`hq host trust --host ${alias} [--fingerprint SHA256:…]\`.`,
    );
    this.alias = alias;
    this.address = address;
    this.recorded = recorded;

    this.name = "HostKeyError";
  }
}

/** `host trust --fingerprint` was given and the host answered with another key: nothing is recorded. */
export class HostKeyMismatch extends Error {
  readonly alias: string;
  readonly got: string;
  readonly expected: string;

  constructor(alias: string, got: string, expected: string) {
    super(
      `host ${alias}: the host answered with key ${got}, not the ${expected} you gave — nothing was recorded`,
    );
    this.alias = alias;
    this.got = got;
    this.expected = expected;

    this.name = "HostKeyMismatch";
  }
}
