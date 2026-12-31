// src/device/quiet.ts -- until when the person wants no alert, on any of their devices. The gateway keeps it and holds the
// alerts (apps/gateway/src/push); this is the app's copy, for the line in You and for what an open page shows itself.
import { useSyncExternalStore } from "react";

import type { Api } from "@/api/api.ts";
import { useNow } from "../app/hooks.ts";

let until: number | null = null;
const listeners = new Set<() => void>();

function keep(next: number | null): void {
  until = next;
  for (const tell of listeners) tell();
}

const subscribe = (tell: () => void) => {
  listeners.add(tell);
  return () => void listeners.delete(tell);
};

/** Is it quiet now? */
export const isQuiet = (): boolean => until !== null && until > Date.now();

/** Reads what the gateway keeps. One that cannot be read changes nothing. */
export const readQuiet = (api: Api, workspace: string): Promise<void> =>
  api.pushKey(workspace).then(
    (r) => keep(r.quiet_until ?? null),
    () => {},
  );

/** Quiet until `next`, or alerts again (null). Throws when the gateway did not take it. */
export async function setQuiet(
  api: Api,
  workspace: string,
  next: number | null,
): Promise<void> {
  keep((await api.pushQuiet(workspace, next)).quiet_until);
}

/** Until when it is quiet, or null; the line goes by itself when the time comes. */
export function useQuiet(): number | null {
  const at = useSyncExternalStore(subscribe, () => until);
  const now = useNow(15_000);
  return at !== null && at > now ? at : null;
}
