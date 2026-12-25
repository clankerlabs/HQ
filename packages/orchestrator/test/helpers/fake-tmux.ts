import fs from "node:fs";
import path from "node:path";

/**
 * A STATEFUL fake `tmux` for the supervision scripts: sessions,
 * windows by name (duplicates allowed, like the real one), a foreground
 * "process" per window and an optional delay before it exits on C-c. Every
 * call is appended to `<dir>/log` with a timestamp, in the order it happened,
 * and the moment a process exits is logged too, so a test can assert that the
 * command was sent AFTER the old one was gone.
 *
 * Knobs (environment of the script under test):
 *   FAKE_TMUX_NEW_WINDOW_DELAY  seconds `new-window` takes (widens a race)
 *   FAKE_TMUX_NEW_SESSION_DELAY seconds `new-session` takes, inside the server's lock
 *   FAKE_TMUX_EXIT_DELAY        seconds a window's process takes to exit on C-c
 *   FAKE_TMUX_IGNORE_CTRL_C     the process never exits
 *   FAKE_TMUX_DEAD              space-separated `session:window` names whose pane is dead
 */
const FAKE_TMUX = `#!/bin/bash
D="\${FAKE_TMUX_DIR:?}"
mkdir -p "$D/windows" "$D/cmd"
stamp() { date +%s.%N; }
echo "$(stamp) $*" >> "$D/log"
cmd="$1"; shift
target=""
fmt=""
name=""
detached=""
sess=""
while [ $# -gt 0 ]; do
  case "$1" in
    -t) target="$2"; shift 2 ;;
    -F) fmt="$2"; shift 2 ;;
    -n) name="$2"; shift 2 ;;
    -s) sess="$2"; shift 2 ;;
    -d|-p) shift ;;
    -x|-y|-c) shift 2 ;;
    *) break ;;
  esac
done
session="\${target%%:*}"
session="\${session#=}"
case "$cmd" in
  # A session is created ALL AT ONCE, like the real server: has-session and
  # new-session take one lock, so a check can never see half a session and two
  # creators can never both pass the duplicate check (the old check-then-write
  # let both through when the machine was loaded, and a test of the SCRIPT failed
  # on the fake's race).
  has-session)
    ( flock 9; grep -qx -- "$session" "$D/sessions" 2>/dev/null ) 9>>"$D/lock" || exit 1
    ;;
  new-session)
    (
      flock 9
      # the real one refuses a second session of the same name
      if grep -qx -- "$sess" "$D/sessions" 2>/dev/null; then echo "duplicate session: $sess" >&2; exit 1; fi
      sleep "\${FAKE_TMUX_NEW_SESSION_DELAY:-0}"
      echo "\${name:-shell}" >> "$D/windows/$sess"
      echo bash > "$D/cmd/$sess:\${name:-shell}"
      echo "$sess" >> "$D/sessions"
    ) 9>>"$D/lock" || exit 1
    ;;
  new-window)
    sleep "\${FAKE_TMUX_NEW_WINDOW_DELAY:-0}"
    echo "$name" >> "$D/windows/$session"
    echo bash > "$D/cmd/$session:$name"
    ;;
  list-windows)
    case "$fmt" in
      '#W') cat "$D/windows/$session" 2>/dev/null ;;
      *) i=0; while IFS= read -r w; do echo "$i: $w (1 panes)"; i=$((i+1)); done < "$D/windows/$session" 2>/dev/null ;;
    esac
    ;;
  list-panes)
    for w in \${FAKE_TMUX_DEAD:-}; do [ "$w" = "$target" ] && { echo 1; exit 0; }; done
    echo 0
    ;;
  display-message)
    # args: -p -t T '#{pane_current_command}'
    cat "$D/cmd/$target" 2>/dev/null
    ;;
  send-keys)
    first="$1"
    if [ "$first" = C-c ]; then
      [ -z "\${FAKE_TMUX_IGNORE_CTRL_C:-}" ] && (
        sleep "\${FAKE_TMUX_EXIT_DELAY:-0}"
        # logged first: once the window reads as a shell, the script may send at once
        echo "$(stamp) EXIT $target" >> "$D/log"
        echo bash > "$D/cmd/$target"
      ) >/dev/null 2>&1 &
    else
      echo node > "$D/cmd/$target"
    fi
    ;;
  *) ;;
esac
exit 0
`;

export function installFakeTmux(bin: string, stateDir: string): string {
  fs.mkdirSync(bin, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(path.join(bin, "tmux"), FAKE_TMUX, { mode: 0o755 });
  return stateDir;
}

/** The window names a session holds, in creation order. */
export function fakeWindows(stateDir: string, session: string): string[] {
  const f = path.join(stateDir, "windows", session);
  return fs.existsSync(f)
    ? fs.readFileSync(f, "utf8").split("\n").filter(Boolean)
    : [];
}

/** The log lines (timestamp stripped), in order. */
export function fakeLog(stateDir: string): string[] {
  const f = path.join(stateDir, "log");
  return fs.existsSync(f)
    ? fs
        .readFileSync(f, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((l) => l.replace(/^\S+ /, ""))
    : [];
}
