/**
 * The ONE masker for secret VALUES that reach a log line.
 *
 * Every value the engine resolves, mints or derives is registered here; every
 * line of remote output (ssh stdout/stderr, streamed through `log` and returned
 * to callers) passes through it, so a value a remote command echoes — a
 * `celld deploy --json` that prints its config, a `docker compose config`, an
 * error quoting an argument — is starred out before it reaches a terminal or a
 * CI log.
 *
 * THE RULE is the one `maskInCi` always had, because they are the same rule:
 * per line of the value (a PEM is masked line by line), trimmed, and only when
 * at least MASK_MIN characters. Shorter fragments are left alone: masking
 * `true` or `443` would star out ordinary words. A value is also masked in its
 * JSON-escaped form (a `wrangler.json` line carries it that way), and the
 * gateway's one-line PEM form is registered by its owner.
 */
export const MASK_MIN = 8;
export const MASK_TOKEN = "***";

/** The maskable fragments of one value: its lines, trimmed, at least MASK_MIN long, plus their JSON-escaped forms. */
export function maskFragments(value: string): string[] {
  const out = new Set<string>();
  for (const line of value.split(/\r?\n/)) {
    const t = line.trim();
    if (t.length < MASK_MIN) continue;
    out.add(t);
    const json = JSON.stringify(t).slice(1, -1);
    if (json.length >= MASK_MIN) out.add(json);
  }
  return [...out];
}

export interface Masker {
  /** Register values; the rule above decides which fragments are held. */
  add(values: Iterable<string | undefined>): void;
  /** Every line of `text` with every held fragment starred out. */
  mask(text: string): string;
  /** A `log` that masks each line before handing it on. */
  wrapLog(log: (line: string) => void): (line: string) => void;
  /** How many fragments are held (never their values). */
  readonly size: number;
}

export function createMasker(initial: Iterable<string> = []): Masker {
  let fragments: string[] = []; // longest first, so a fragment inside another is not left half-starred
  const held = new Set<string>();
  const masker: Masker = {
    add(values) {
      let changed = false;
      for (const v of values) {
        if (!v) continue;
        for (const f of maskFragments(v)) {
          if (held.has(f)) continue;
          held.add(f);
          changed = true;
        }
      }
      if (changed) fragments = [...held].sort((a, b) => b.length - a.length);
    },
    mask(text) {
      if (fragments.length === 0) return text;
      let out = text;
      for (const f of fragments)
        if (out.includes(f)) out = out.split(f).join(MASK_TOKEN);
      return out;
    },
    wrapLog(log) {
      return (line) => log(masker.mask(line));
    },
    get size() {
      return held.size;
    },
  };
  masker.add(initial);
  return masker;
}

/**
 * The process-wide masker: `pickResolved` registers every value a provider
 * resolves, the engine registers what it mints or derives, and the ssh runner
 * masks through it. One per process, because a CLI invocation is one run.
 */
export const sharedMasker: Masker = createMasker();
