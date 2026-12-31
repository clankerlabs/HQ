// src/device/notify-state.ts -- whether notifications really show, as ONE word. Three things decide it: the
// person's choice in the app, the browser's own permission, and, on an iPhone or iPad, whether the app is
// on the Home Screen. Plain TypeScript (notify-state.test.ts).
//
//   install      an iPhone or iPad gives them only to an app on its Home Screen, and this is a browser tab
//   unsupported  this browser has none
//   blocked      the browser refuses them for this site: only its own settings change that
//   off          the person turned them off here
//   ask          wanted, but the browser was never asked: turning the switch on asks it
//   on           they show

export type NotifyState =
  | "install"
  | "unsupported"
  | "blocked"
  | "off"
  | "ask"
  | "on";
export type Permission = "default" | "denied" | "granted" | "unsupported";

export function notifyState(
  setting: string | null | undefined,
  permission: Permission,
  mustInstall = false,
): NotifyState {
  if (mustInstall) return "install";
  if (permission === "unsupported") return "unsupported";
  if (permission === "denied") return "blocked";
  if (setting === "off") return "off";
  return permission === "granted" ? "on" : "ask";
}

/** Is this an iPhone or iPad (an iPad says it is a Mac, one that is touched) showing the app in a browser tab? */
export function needsHomeScreen({
  userAgent,
  touchPoints,
  standalone,
}: {
  userAgent: string;
  touchPoints: number;
  standalone: boolean;
}): boolean {
  return (
    !standalone &&
    (/iPhone|iPad|iPod/.test(userAgent) ||
      (/Macintosh/.test(userAgent) && touchPoints > 1))
  );
}

export interface QuietChoice {
  readonly name: "tomorrow" | "monday";
  readonly until: number;
}

/** Until when a person can ask for quiet: nine in the morning of the next day, or of the next Monday where that is another day. */
export function quietChoices(now: Date): QuietChoice[] {
  const at = (days: number) =>
    new Date(
      now.getFullYear(),
      now.getMonth(),
      now.getDate() + days,
      9,
    ).getTime();
  const toMonday = (8 - now.getDay()) % 7 || 7;
  return [
    { name: "tomorrow", until: at(1) },
    ...(toMonday > 1 ? [{ name: "monday", until: at(toMonday) } as const] : []),
  ];
}
