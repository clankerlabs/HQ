// src/home/use-waiting-runs.ts -- the runs of my connectors' schedules that wait for my yes (gateway's src/tools-waiting.js).
// Nothing on the board tells of them, so they are asked for: when the app opens or is come back to, and each minute it is
// looked at. The answer is empty, and cheap, for whoever has no schedule that asks.

import { useEffect, useState } from "react";

import type { WaitingRun } from "@/api/answers.ts";
import { useOffered } from "@/composer/run-workflow-view.tsx";
import { useApp } from "../app/app-context.tsx";
import { useRead } from "../app/use-read.ts";

const EVERY_MS = 60_000;
const NONE: readonly WaitingRun[] = [];

export interface WaitingRuns {
  list: readonly WaitingRun[];
  /** Ask again now: one was answered. */
  again: () => void;
}

export function useWaitingRuns(signedIn: boolean): WaitingRuns {
  const { api } = useApp();
  const asks = !!useOffered(signedIn ? api : null)?.some((r) => r.hosted);
  const [tick, setTick] = useState(0);
  useEffect(() => {
    if (!asks) return undefined;
    const look = () => {
      if (document.visibilityState === "visible") setTick((n) => n + 1);
    };
    const t = setInterval(look, EVERY_MS);
    document.addEventListener("visibilitychange", look);
    return () => {
      clearInterval(t);
      document.removeEventListener("visibilitychange", look);
    };
  }, [asks]);
  const read = useRead(
    asks ? () => api.waitingRuns() : null,
    [api, asks],
    [tick],
  );
  return { list: read.data ?? NONE, again: read.again };
}
