// src/app/use-submit.ts -- one thing a person sends (a form, an answer, a button that calls the board),
// on its lifecycle (src/app/submit-lifecycle.ts): busy while it is out, the reason when it did not go, and a
// second press while one is out is not a second request.

import { useCallback, useState } from "react";

import { submission, type SubmissionState } from "@/app/submit-lifecycle.ts";
import { messageOf } from "@/api/failure.ts";
import { useLifecycle } from "./use-lifecycle.ts";

interface Submit {
  state: SubmissionState;
  busy: boolean;
  /** Why it did not go, in words; null in every state but `failed`. */
  error: string | null;
  /** Sends: true once it went, false when it was refused or one is out already. Never throws. */
  run(call: () => Promise<unknown>): Promise<boolean>;
  /** What is being sent changed: the last failure is about something else now. */
  edited(): void;
}

export function useSubmit(): Submit {
  const [state, send] = useLifecycle(submission);
  const [why, setWhy] = useState("");
  const run = useCallback(
    async (call: () => Promise<unknown>) => {
      if (!send("submit").ok) return false;
      try {
        await call();
      } catch (e) {
        setWhy(messageOf(e));
        send("refused");
        return false;
      }
      send("succeeded");
      return true;
    },
    [send],
  );
  const edited = useCallback(() => void send("edited"), [send]);
  return {
    state,
    busy: state === "sending",
    error: state === "failed" ? why : null,
    run,
    edited,
  };
}
