import { shellQuote } from "../host/shell.js";

/**
 * `env.minted`: secrets that only a repository's own services share with each other. The engine makes
 * each one at random, once per container, and keeps it: the next provision reads it back from the env
 * file it wrote on the host (the same way a member keeps its Redis REST token), so it is stable for as
 * long as the container's files are and is made again after a purge. No host store holds one and no
 * person sets one. A value is worthless anywhere else, which is what separates it from `env.secrets`
 * (a credential for another host, which the egress proxy swaps and the store holds).
 */

/** What an environment variable's name is: safe inside the `sed` the host runs and in a shell assignment. */
export const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** A value as the env file or the host's state answer holds it: `'…'` (the engine's own quoting) or `"…"`. */
export function unquoteEnv(raw: string): string {
  const q = /^'(.*)'$/.exec(raw.trim());
  return q ? q[1]! : raw.trim().replace(/^"(.*)"$/, "$1");
}

/** One member whose kept values are to be read back: `service` is the pod slug, or `""` for a single container. */
export interface MintedRead {
  service: string;
  /** The env file an earlier provision wrote, on the host. */
  envFile: string;
  names: readonly string[];
}

/** The lines `parseMinted` reads: one per kept value, none for a file or a name that is not there. */
export function mintedReadLines(reads: readonly MintedRead[]): string[] {
  const lines: string[] = [];
  for (const r of reads) {
    const f = shellQuote(r.envFile);
    for (const name of r.names) {
      if (!ENV_NAME.test(name))
        throw new Error(`\`${name}\` is not an environment variable name`);
      lines.push(
        `if [ -f ${f} ]; then v="$(sed -n 's/^${name}=//p' ${f} | head -1)"; if [ -n "$v" ]; then printf 'minted=%s:%s:%s\\n' ${shellQuote(r.service)} ${shellQuote(name)} "$v"; fi; fi`,
      );
    }
  }
  return lines;
}

/** The kept values by service, then name. The env file quotes a value (`'…'`); the quotes are taken off. */
export function parseMinted(
  output: string,
): Record<string, Record<string, string>> {
  const out: Record<string, Record<string, string>> = {};
  for (const m of output.matchAll(
    /^minted=([^:\n]*):([A-Za-z0-9_]+):(.*)$/gm,
  )) {
    const value = unquoteEnv(m[3]!);
    if (value === "") continue;
    (out[m[1]!] ??= {})[m[2]!] = value;
  }
  return out;
}

/** Each name's value: the one kept on the host, else a new one from `mint`. */
export function mintedValues(
  names: readonly string[],
  kept: Readonly<Record<string, string>> | undefined,
  mint: () => string,
): Record<string, string> {
  return Object.fromEntries(names.map((n) => [n, kept?.[n] ?? mint()]));
}
