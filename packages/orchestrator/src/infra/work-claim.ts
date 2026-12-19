/**
 * What a shared work folder's claim file says about who holds the folder, and what to do about it.
 * `claimSharedWorkdir` (`automation.ts`) reads the file when it cannot create it and asks this:
 * a reading is one of four, each with exactly one verdict, so no combination of "the file names a
 * pid", "that pid is running" and "it is ours" is decided by the order of a few `try` blocks.
 *
 *   mine        the file names this process: the folder is ours already                 -> keep
 *   running     it names another process that is running (or one of another user's)    -> refuse
 *   gone        it names a process that is no longer running: its run is over          -> replace
 *   unreadable  it names no process (empty, damaged, or removed since it was found)    -> replace
 *
 * `keep` and `replace` claim the folder; `refuse` leaves it to its holder and the stage uses its own.
 */
type ClaimReading = "mine" | "running" | "gone" | "unreadable";

type ClaimVerdict = "keep" | "refuse" | "replace";

/** One verdict per reading: a reading added to the union is a compile error here until it is decided. */
const VERDICT: Readonly<Record<ClaimReading, ClaimVerdict>> = {
  mine: "keep",
  running: "refuse",
  gone: "replace",
  unreadable: "replace",
};

/** Read the file's text (undefined: it could not be read) against this process's pid and a probe of other pids. */
export function readClaim(
  text: string | undefined,
  mine: string,
  probe: (pid: number) => "running" | "gone",
): ClaimReading {
  const holder = text?.trim();
  if (holder === undefined) return "unreadable";
  if (holder === mine) return "mine";
  if (!/^\d+$/.test(holder)) return "unreadable";
  return probe(Number(holder));
}

export function claimVerdict(reading: ClaimReading): ClaimVerdict {
  return VERDICT[reading];
}
