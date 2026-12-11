# state.sh -- the shell convention for state kept in files (POSIX sh).
#
# SOURCED by the pod scripts (installed at /usr/local/lib/factory/state.sh),
# never run. It sets no shell option and defines only `state_*` functions and
# `_state_*` helpers, so it is safe under `set -eu` and under dash, bash and
# busybox sh alike (no bashisms: no [[ ]], no local, no arrays, no `read -a`).
#
# A state file holds ONE word (its first line). Two rules:
#
#   1. A transition is ONE atomic write. `state_move` checks the file says FROM
#      and replaces it with TO by writing a temp file in the SAME directory and
#      `mv -f`ing it over, all under `flock` on FILE.lock when `flock` exists,
#      so a reader sees FROM or TO and never a half-written file, and of two
#      racing moves for the same FROM exactly one wins. Without `flock` the
#      write is still atomic (the rename) but two racers can both pass the
#      check; every pod image has util-linux, so that arm is for a bare host.
#   2. A transition that needs an outside effect (revoke a key, flip a rule,
#      post a message) records an INTENT first and commits it after the effect.
#      `state_intent_pending` lists the intents a crash left open, oldest
#      first, so a boot recovery step finishes or reverts them and then
#      commits or aborts each one.
#
# Return codes: 0 done, 1 REFUSED (the state was not what the caller said; a
# message on stderr), 2 misuse or an I/O failure (a message on stderr).
#
#   state_read FILE                        print the state word, nothing if absent
#   state_move FILE FROM TO                FROM -> TO; FROM `-` = FILE must be absent
#   state_intent_begin DIR NAME [PAYLOAD]  record an open intent (refused if open)
#   state_intent_commit DIR NAME           the effect is done: close the intent
#   state_intent_abort DIR NAME            the effect was reverted: close the intent
#   state_intent_pending DIR               open intent names, one per line, oldest first
#   state_intent_payload DIR NAME          print the payload of an open intent

_state_err() {
  printf 'state: %s\n' "$*" >&2
}

# A state word and an intent name are one token of [A-Za-z0-9._:-], so a word
# can never carry a newline, a space or a path separator into a file name.
_state_word_ok() {
  case "$1" in
    '' | *[!A-Za-z0-9._:-]*) return 1 ;;
  esac
  return 0
}

_state_name_ok() {
  _state_word_ok "$1" || return 1
  case "$1" in .*) return 1 ;; esac
  return 0
}

# _state_locked LOCKFILE COMMAND [ARG...] -- run the command with the lock held
# (no lock where flock is missing). The command's exit status is returned.
_state_locked() {
  _state_lockfile=$1
  shift
  if command -v flock >/dev/null 2>&1; then
    (
      flock 9 || exit 2
      "$@"
    ) 9>>"$_state_lockfile"
  else
    "$@"
  fi
}

# state_read FILE -- the state word on stdout (its first line), nothing when
# the file is absent or empty. Returns 0 for a missing file.
state_read() {
  if [ $# -ne 1 ]; then
    _state_err "usage: state_read FILE"
    return 2
  fi
  [ -f "$1" ] || return 0
  _state_w=
  IFS= read -r _state_w <"$1" || :
  [ -z "$_state_w" ] || printf '%s\n' "$_state_w"
  return 0
}

_state_move_locked() {
  _state_f=$1
  _state_from=$2
  _state_to=$3
  if [ "$_state_from" = "-" ]; then
    if [ -e "$_state_f" ]; then
      _state_err "refused: $_state_f exists (holds '$(state_read "$_state_f")'), expected it absent"
      return 1
    fi
  else
    if [ ! -f "$_state_f" ]; then
      _state_err "refused: $_state_f is absent, expected '$_state_from'"
      return 1
    fi
    _state_cur=$(state_read "$_state_f")
    if [ "$_state_cur" != "$_state_from" ]; then
      _state_err "refused: $_state_f holds '$_state_cur', expected '$_state_from' (moving to '$_state_to')"
      return 1
    fi
  fi
  _state_tmp=$_state_f.tmp.$$
  if ! printf '%s\n' "$_state_to" >"$_state_tmp"; then
    rm -f "$_state_tmp"
    _state_err "cannot write $_state_tmp"
    return 2
  fi
  if ! mv -f "$_state_tmp" "$_state_f"; then
    rm -f "$_state_tmp"
    _state_err "cannot replace $_state_f"
    return 2
  fi
  return 0
}

# state_move FILE FROM TO -- see the header. FROM `-` means "FILE must not exist".
state_move() {
  if [ $# -ne 3 ]; then
    _state_err "usage: state_move FILE FROM TO"
    return 2
  fi
  if [ -z "$1" ]; then
    _state_err "state_move: empty file name"
    return 2
  fi
  if [ "$2" != "-" ] && ! _state_word_ok "$2"; then
    _state_err "state_move: bad FROM word '$2'"
    return 2
  fi
  if [ "$3" = "-" ] || ! _state_word_ok "$3"; then
    _state_err "state_move: bad TO word '$3'"
    return 2
  fi
  if [ ! -d "$(dirname -- "$1")" ]; then
    _state_err "state_move: no directory for $1"
    return 2
  fi
  _state_locked "$1.lock" _state_move_locked "$1" "$2" "$3"
}

# --- intents ----------------------------------------------------------------
# DIR/NAME.intent holds the sequence number on its first line (so "oldest
# first" is exact, not a clock's guess) and the payload on its second. It is
# created whole by a temp file + `mv`, so a crash never leaves a half intent;
# DIR/.intent.lock serializes begin and the counter DIR/.intent-seq.

_state_intent_begin_locked() {
  _state_dir=$1
  _state_name=$2
  _state_payload=$3
  if [ -e "$_state_dir/$_state_name.intent" ]; then
    _state_err "refused: intent $_state_name is already open in $_state_dir"
    return 1
  fi
  _state_seq=0
  if [ -f "$_state_dir/.intent-seq" ]; then
    IFS= read -r _state_seq <"$_state_dir/.intent-seq" || :
  fi
  case "$_state_seq" in '' | *[!0-9]*) _state_seq=0 ;; esac
  _state_seq=$((_state_seq + 1))
  if ! { printf '%s\n' "$_state_seq" >"$_state_dir/.intent-seq.tmp.$$" \
    && mv -f "$_state_dir/.intent-seq.tmp.$$" "$_state_dir/.intent-seq"; }; then
    rm -f "$_state_dir/.intent-seq.tmp.$$"
    _state_err "cannot write the intent counter in $_state_dir"
    return 2
  fi
  if ! { printf '%s\n%s\n' "$_state_seq" "$_state_payload" \
    >"$_state_dir/.$_state_name.intent.tmp.$$" \
    && mv -f "$_state_dir/.$_state_name.intent.tmp.$$" "$_state_dir/$_state_name.intent"; }; then
    rm -f "$_state_dir/.$_state_name.intent.tmp.$$"
    _state_err "cannot write intent $_state_name in $_state_dir"
    return 2
  fi
  return 0
}

_state_intent_close_locked() {
  _state_dir=$1
  _state_name=$2
  _state_verb=$3
  if [ ! -f "$_state_dir/$_state_name.intent" ]; then
    _state_err "refused: $_state_verb of intent $_state_name, which is not open in $_state_dir"
    return 1
  fi
  if ! rm -f "$_state_dir/$_state_name.intent"; then
    _state_err "cannot remove intent $_state_name in $_state_dir"
    return 2
  fi
  return 0
}

# _state_intent_args VERB DIR NAME -- shared argument checks.
_state_intent_args() {
  if [ ! -d "$2" ]; then
    _state_err "$1: no directory '$2'"
    return 2
  fi
  if ! _state_name_ok "$3"; then
    _state_err "$1: bad intent name '$3'"
    return 2
  fi
  return 0
}

# state_intent_begin DIR NAME [PAYLOAD] -- PAYLOAD is one line of text.
state_intent_begin() {
  if [ $# -lt 2 ] || [ $# -gt 3 ]; then
    _state_err "usage: state_intent_begin DIR NAME [PAYLOAD]"
    return 2
  fi
  _state_intent_args state_intent_begin "$1" "$2" || return 2
  case "${3-}" in
    *'
'*)
      _state_err "state_intent_begin: the payload is one line"
      return 2
      ;;
  esac
  _state_locked "$1/.intent.lock" _state_intent_begin_locked "$1" "$2" "${3-}"
}

# state_intent_commit DIR NAME -- the effect is done; close the intent.
state_intent_commit() {
  if [ $# -ne 2 ]; then
    _state_err "usage: state_intent_commit DIR NAME"
    return 2
  fi
  _state_intent_args state_intent_commit "$1" "$2" || return 2
  _state_locked "$1/.intent.lock" _state_intent_close_locked "$1" "$2" commit
}

# state_intent_abort DIR NAME -- the effect was reverted; close the intent.
state_intent_abort() {
  if [ $# -ne 2 ]; then
    _state_err "usage: state_intent_abort DIR NAME"
    return 2
  fi
  _state_intent_args state_intent_abort "$1" "$2" || return 2
  _state_locked "$1/.intent.lock" _state_intent_close_locked "$1" "$2" abort
}

# state_intent_payload DIR NAME -- the payload line of an open intent.
state_intent_payload() {
  if [ $# -ne 2 ]; then
    _state_err "usage: state_intent_payload DIR NAME"
    return 2
  fi
  _state_intent_args state_intent_payload "$1" "$2" || return 2
  if [ ! -f "$1/$2.intent" ]; then
    _state_err "refused: intent $2 is not open in $1"
    return 1
  fi
  _state_n=0
  while IFS= read -r _state_line; do
    _state_n=$((_state_n + 1))
    if [ "$_state_n" -ge 2 ]; then
      printf '%s\n' "$_state_line"
      break
    fi
  done <"$1/$2.intent"
  return 0
}

# state_intent_pending DIR -- the open intents' names, oldest first.
state_intent_pending() {
  if [ $# -ne 1 ]; then
    _state_err "usage: state_intent_pending DIR"
    return 2
  fi
  if [ ! -d "$1" ]; then
    _state_err "state_intent_pending: no directory '$1'"
    return 2
  fi
  for _state_p in "$1"/*.intent; do
    [ -f "$_state_p" ] || continue
    _state_seq=
    IFS= read -r _state_seq <"$_state_p" || :
    _state_b=${_state_p##*/}
    printf '%s %s\n' "${_state_seq:-0}" "${_state_b%.intent}"
  done | sort -n -k1,1 | while IFS=' ' read -r _state_s _state_n; do
    printf '%s\n' "$_state_n"
  done
  return 0
}
