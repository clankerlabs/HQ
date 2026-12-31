// Whether the person is looking at the conversation: the tab is in front, the
// window has focus, and the timeline is the pane showing (on a phone a thread
// or the info pane covers it). Only then does news count as read and stay quiet.
export interface Attention {
  readonly visibility?: string;
  readonly focused?: boolean;
  readonly covered?: boolean;
}
export const looking = ({
  visibility = "visible",
  focused = true,
  covered = false,
}: Attention = {}): boolean => visibility !== "hidden" && !!focused && !covered;
