// Trying a review's change before it is approved: the pod runs it at the dev address, on a copy of the data
// (images/bin/factory-try). This is the side that asks for it and reads where it stands, in the folder that the
// containers of the pod share.
import {
  existsSync,
  readFileSync,
  readdirSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { Review } from "../client/wire.ts";

/** The states of a trial, as factory-try writes them. */
export type TrialState = "STARTING" | "RUNNING" | "STOPPING" | "FAILED";

/** What is being tried, or why the last one did not start. */
interface Trial {
  review: string;
  repo: string;
  head: string;
  state: TrialState;
  /** What it is busy with while it starts: code, data, packages, app. */
  step: string;
}

/** What the app shows of it. */
export interface Trials {
  /** The repositories whose changes can be tried here. */
  repos: string[];
  hostname: string;
  now: Trial | null;
}

/** How long a request has to be taken up, and how often its state is read. */
const TAKEN_MS = 15_000;
const LOOK_MS = 500;

const TRY_USAGE =
  "`/try <review>` runs a review's change at the dev address, on a copy of the data. `/try stop` ends it.";

const NO_ANSWER =
  "The project's container did not answer. Try again in a minute.";

const read = (file: string): string => {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return "";
  }
};

/** null where no change can be tried. */
export function readTrials(dir: string, hostname: string): Trials | null {
  const repos = (existsSync(dir) ? readdirSync(dir) : [])
    .filter((f) => f.endsWith(".ready"))
    .map((f) => f.slice(0, -".ready".length))
    .sort();
  if (!repos.length) return null;
  const state = read(path.join(dir, "state")).trim();
  const { review, repo, head, step } = about(dir);
  return {
    repos,
    hostname,
    now: state
      ? {
          review: review ?? "",
          repo: repo ?? "",
          head: head ?? "",
          state: state as TrialState,
          step: step ?? "",
        }
      : null,
  };
}

function about(dir: string): Record<string, string | undefined> {
  const text = read(path.join(dir, "now.json"));
  return text ? JSON.parse(text) : {};
}

function request(dir: string, repo: string, body: object): void {
  const file = path.join(dir, `${repo}.request`);
  writeFileSync(`${file}.tmp`, JSON.stringify(body));
  renameSync(`${file}.tmp`, file);
}

/** What a `/try` says back, and whether it did what was asked. */
export interface Tried {
  ok: boolean;
  text: string;
}
const no = (text: string): Tried => ({ ok: false, text });

/**
 * `/try <review>` and `/try stop`, for the owner alone: the pod is theirs. Ends when the change runs, when it is known
 * why it does not, or when it is stopped; `onMove` hears every step in between.
 */
export async function tryChange({
  dir,
  hostname,
  what,
  byOwner,
  owner,
  readReview,
  onMove,
  takenMs = TAKEN_MS,
}: {
  dir: string;
  hostname: string;
  what: string | undefined;
  byOwner: boolean;
  owner: string;
  readReview: (id: string) => Promise<Review>;
  onMove: () => void;
  takenMs?: number;
}): Promise<Tried> {
  const here = readTrials(dir, hostname);
  if (!here)
    return no("No project here can run a change on a copy of its data.");
  if (!what) return { ok: true, text: TRY_USAGE };
  if (!byOwner) return no(`Only ${owner} tries changes here.`);
  const { now } = here;
  const stop = async (): Promise<boolean> => {
    if (!now) return true;
    request(dir, now.repo, { action: "stop" });
    return (await settled(dir, now.review, onMove, takenMs, [""])) === "";
  };
  if (what === "stop") {
    if (!now) return { ok: true, text: "Nothing is being tried." };
    return (await stop())
      ? {
          ok: true,
          text: "Stopped. The copy of the code and the data is gone.",
        }
      : no(NO_ANSWER);
  }
  const review = await readReview(what);
  if (!here.repos.includes(review.repo))
    return no(
      `A change of ${review.repo} cannot be tried here: it needs a database of its own in the pod and a Procfile.`,
    );
  // One at a time: this one takes the place of the last.
  if (!(await stop())) return no(NO_ANSWER);
  request(dir, review.repo, {
    action: "start",
    review: review.id,
    head: review.head,
  });
  const state = await settled(dir, review.id, onMove, takenMs, [
    "RUNNING",
    "FAILED",
  ]);
  if (state === "RUNNING")
    return {
      ok: true,
      text: `The change runs${hostname ? ` at https://${hostname}` : ""}, on a copy of the data. Stop it with \`/try stop\`.`,
    };
  if (state === "FAILED") {
    const lines = (about(dir).text ?? "").split("\n");
    const why = lines.pop() ?? "";
    return no(
      `The change does not start: ${why}.${lines.length ? `\n\n\`\`\`\n${lines.join("\n")}\n\`\`\`` : ""}`,
    );
  }
  return no(state === "" ? "Stopped." : NO_ANSWER);
}

/** Waits until the trial is in one of `ends`. Once it was taken up, its absence is an end too. */
async function settled(
  dir: string,
  review: string,
  onMove: () => void,
  takenMs: number,
  ends: readonly string[],
): Promise<string | null> {
  const takenBy = Date.now() + takenMs;
  let seen = "";
  let isTaken = false;
  for (;;) {
    await sleep(LOOK_MS);
    const now = readTrials(dir, "")?.now;
    const state = now?.review === review ? now.state : "";
    const looks = `${state} ${now?.step}`;
    if (looks !== seen) onMove();
    seen = looks;
    if (ends.includes(state)) return state;
    if (state === "STARTING" || state === "STOPPING") isTaken = true;
    else if (isTaken) return state;
    else if (Date.now() > takenBy) return null;
  }
}
