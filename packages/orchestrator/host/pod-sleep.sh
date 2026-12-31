# The pods' sleep, on the host. Written by `hq fleet sync` from the fleet's `sync.sleep`; edit it there.
#
#   pod-sleep.sh tick                     one look at every pod (a timer runs it every minute)
#   pod-sleep.sh sleep <pod>              put a pod to sleep now
#   pod-sleep.sh wake <pod> [<why>]       start what the sleep stopped
#   pod-sleep.sh keep <pod> <seconds>     keep it awake until then (0: no longer)
#   pod-sleep.sh release <pod>            a verb is about to start or remove the pod: forget the sleep
#   pod-sleep.sh report                   what is known of each pod, one JSON object a line
#   pod-sleep.sh off                      wake every pod: the fleet no longer asks for any sleep
#
# A pod is awake or asleep. Asleep keeps its `net` container (the tailnet device, the name, the ssh port), its
# volumes and its files; every other container is stopped, none is removed. It is put to sleep only when
# NOTHING of it was in use for SLEEP_AFTER seconds, and whatever cannot be measured counts as in use:
#
#   ssh       somebody is connected
#   web       a page of its address is open: a connection from outside to a port behind the sign-in
#   job       a program started from a terminal of the pod still runs (a build, a test, an agent's command), for
#             three times SLEEP_AFTER at most: a development server is one too, and must not hold a pod for good. The
#             pod's own windows are not work: they look again every few seconds, so each look would be a new program
#   question  an agent waits for its owner's answer, however long that takes: the runner shows it as a program of its
#             own for as long as the question is open (WAITING in packages/coordinator/src/agent/questions.ts)
#   run       a `pod run` is in the pod
#   cpu       its containers used more than SLEEP_CPU percent of one processor since the last look: a build does,
#             development servers and databases that wait for somebody stay far below it
#   traffic   it received more than SLEEP_NET bytes a minute since the last look (a download)
#   keep      a person asked to keep it awake
#
# State, one file a pod in $dir/state: `last` (when it was last in use, and why), `sample` (the counters of the last
# look), `uses` (every look of late that found it in use, and why), `asleep` (since when, and what was stopped), `keep`, `woken` (the last day the schedule woke it), `would`.
set -u
dir="${SLEEP_BASE:?}/sleep"
state="$dir/state"
# Where the kernel says what a container used; a test gives its own.
proc="${SLEEP_PROC:-/proc}"
sys="${SLEEP_SYS:-/sys/fs/cgroup}"
now=$(date -u +%s)
stamp() { date -u -d "@$1" +%Y-%m-%dT%H:%M:%SZ; }
log() { printf '%s %s\n' "$(stamp "$now")" "$*" >>"$dir/log"; }
put() { printf '%s\n' "$2" >"$1.tmp" && mv -f "$1.tmp" "$1"; }
# Drop state files of one pod, by kind: the one place this script deletes anything.
forget() {
  pod="$1"
  shift
  for kind in "$@"; do rm -f -- "${state:?}/${pod:?}.${kind:?}"; done
}
first() {
  n=$(cut -d' ' -f1 "$1" 2>/dev/null)
  case "$n" in '' | *[!0-9]*) echo 0 ;; *) echo "$n" ;; esac
}
rest() { cut -s -d' ' -f2- "$1" 2>/dev/null; }
used() { put "$state/$1.last" "$now $2"; }

record() { printf '%s/containers/%s/container.json' "$SLEEP_BASE" "$1"; }
compose() {
  cp="$1"
  shift
  docker compose -p "$cp" -f "$SLEEP_BASE/containers/$cp/docker-compose.$cp.yml" "$@"
}
# The pods whose record this engine wrote and nothing is removing.
pods() {
  for f in "$SLEEP_BASE"/containers/*/container.json; do
    [ -f "$f" ] || continue
    jq -r 'select(.v == 2 and .phase != "tearing-down") | .project' "$f" 2>/dev/null
  done
}
net_pid() { docker inspect -f '{{if .State.Running}}{{.State.Pid}}{{end}}' "$(jq -r .pod.net "$(record "$1")")" 2>/dev/null; }
# The pod's running containers but `net`, as `<id> <service>`.
working() {
  docker ps --no-trunc --filter "label=com.docker.compose.project=$1" --format '{{.ID}} {{.Label "com.docker.compose.service"}}' | awk '$2 != "net"'
}

# The ports behind the sign-in, as the routes the host serves name them, each in the given form: a port anybody can
# reach wakes nothing and keeps nothing awake.
web_ports() { # pod form
  awk -v form="$2 " '/^# wakes:( [0-9]+)+$/ { for (i = 3; i <= NF; i++) if ($i > 0 && $i < 65536) printf form, $i; exit }' "$SLEEP_BASE/dynamic/$1.yml" 2>/dev/null
}

# ---- the listener that wakes a sleeping pod when somebody connects over ssh or opens its web address ----
waker_unit() { printf 'hq-pod-wake-%s' "$1"; }
systemd() { [ -d /run/systemd/system ]; }
waker_on() {
  if systemd; then
    systemctl is-active --quiet "$(waker_unit "$1")"
  else [ -f "$state/$1.waker" ] && kill -0 "$(cat "$state/$1.waker")" 2>/dev/null; fi
}
waker_start() {
  [ "$SLEEP_SSH$SLEEP_WEB" != 00 ] || return 0
  waker_on "$1" && return 0
  command -v python3 >/dev/null 2>&1 && command -v nsenter >/dev/null 2>&1 || {
    log "$1: no python3 or nsenter here: neither ssh nor its web address wakes it"
    return 0
  }
  pid=$(net_pid "$1")
  [ -n "$pid" ] || return 0
  ports=""
  [ "$SLEEP_SSH" = 0 ] || ports=$(jq -r '[.repos[] | select(.kind == "container") | .sshPort] | unique | map(tostring) | join(" ")' "$(record "$1")")
  [ "$SLEEP_WEB" = 0 ] || ports="$ports $(web_ports "$1" web:%d)"
  [ -n "${ports# }" ] || return 0
  # In the pod's own network, where its sshd would listen: nothing in the pod is asked, and nothing in it may ask the host.
  if systemd; then
    # shellcheck disable=SC2086
    systemd-run --quiet --collect --unit="$(waker_unit "$1")" nsenter -t "$pid" -n python3 -I "$dir/pod-wake.py" "$dir/pod-sleep.sh" "$1" $ports 9>&- \
      || log "$1: the listener that wakes it did not start"
  else
    # shellcheck disable=SC2086
    setsid nsenter -t "$pid" -n python3 -I "$dir/pod-wake.py" "$dir/pod-sleep.sh" "$1" $ports </dev/null >>"$dir/log" 2>&1 8>&- 9>&- &
    put "$state/$1.waker" "$!"
  fi
}
waker_stop() {
  if systemd; then
    systemctl stop "$(waker_unit "$1")" >/dev/null 2>&1
  elif waker_on "$1"; then kill "$(cat "$state/$1.waker")" 2>/dev/null; fi
  forget "$1" waker
}

# ---- is it in use? prints why, or nothing ----
in_use() {
  p="$1"
  keep=$(first "$state/$p.keep")
  [ "$keep" -gt "$now" ] && {
    echo "kept awake until $(stamp "$keep")"
    return
  }
  cpu=0
  seen=""
  bytes=0
  for id in $(working "$p" | cut -d' ' -f1); do
    pid=$(docker inspect -f '{{.State.Pid}}' "$id" 2>/dev/null)
    [ "${pid:-0}" -gt 0 ] 2>/dev/null || {
      echo "unknown: a container could not be read"
      return
    }
    top=$(docker top "$id" -eo pid,ppid,tpgid,etimes,args 2>/dev/null) || {
      echo "unknown: its processes could not be read"
      return
    }
    busy=$(printf '%s\n' "$top" | awk -v most="$((SLEEP_AFTER * 3))" '
      NR == 1 { next }
      { pid[NR] = $1; up[$1] = $2; tty[$1] = ($3 != -1); age[$1] = $4; a = $0; sub(/^ *[0-9]+ +[0-9]+ +-?[0-9]+ +[0-9]+ +/, "", a); args[$1] = a }
      # The programs `factory-start` keeps in windows of their own, run by name or through a shell.
      function own(a) { return a ~ /^([^ ]*\/)?((ba|da)?sh +)?([^ ]*\/)?factory-(auto-sync|watchdog)( |$)/ }
      # What only waits is not work (the script that waits still is), and nor is a chat runner between two starts:
      # the coding agent it starts for a message is a program of its own.
      function idle(a) { return a ~ /^([^ ]*\/)?sleep( |$)/ || a ~ / agent run --harness / || a ~ / agent clear --name / }
      END {
        for (n in pid) if (args[pid[n]] ~ /^sshd(-session)?: [^ ]+@/) { print "ssh"; exit }
        for (n in pid) if (args[pid[n]] ~ / read hq_waits_for_owner$/) { print "question"; exit }
        for (n in pid) { p = pid[n]
          if (age[p] > most || idle(args[p])) continue
          # Its oldest ancestor that has a terminal: started well before this one, it is a prompt this was started from.
          root = ""; ours = 0
          for (q = p; q in up; q = up[q]) { if (tty[q]) root = q; if (own(args[q])) ours = 1 }
          if (ours) continue
          # The program alone, never its arguments: a command line can hold a secret, and this is logged.
          if (root != "" && root != p && age[root] > age[p] + 120) { split(args[p], w, " "); sub(/.*\//, "", w[1]); print "job: " substr(w[1], 1, 40); exit } }
      }')
    [ -n "$busy" ] && {
      echo "$busy"
      return
    }
    for one in $(printf '%s\n' "$top" | awk 'NR > 1 { print $1 }'); do
      case "$(readlink "$proc/$one/cwd" 2>/dev/null)/" in */.runs/*)
        echo "run"
        return
        ;;
      esac
    done
    group=$(sed -n 's/^0:://p' "$proc/$pid/cgroup" 2>/dev/null)
    # The container's own group, above whatever its first program made below it.
    case "$group" in *"$id"*)
      tail="${group#*"$id"}"
      group="${group%%"$id"*}$id${tail%%/*}"
      ;;
    esac
    spent=$(awk '$1 == "usage_usec" { print $2 }' "$sys$group/cpu.stat" 2>/dev/null)
    # The older layout of the same counter, in nanoseconds.
    [ -n "$spent" ] || spent=$(awk '{ printf "%d", $1 / 1000 }' "$sys/cpuacct$group/cpuacct.usage" 2>/dev/null)
    [ -n "$spent" ] || {
      echo "unknown: its processor time could not be read"
      return
    }
    cpu=$((cpu + spent))
    ns=$(readlink "$proc/$pid/ns/net")
    case " $seen " in *" $ns "*) ;; *)
      seen="$seen $ns"
      # Established (01), to one of the ports, from anywhere but the pod itself: its own checks come from 127.0.0.1.
      open=$(cat "$proc/$pid/net/tcp" "$proc/$pid/net/tcp6" 2>/dev/null | awk -v ports=" $(web_ports "$p" %04X)" '
        $4 == "01" { n = split($2, l, ":"); split($3, r, ":")
          if (index(ports, " " l[n] " ") && r[1] !~ /^(0000000000000000FFFF0000)?......7F$/ && r[1] != "00000000000000000000000001000000") { print "web"; exit } }')
      [ -n "$open" ] && {
        echo "$open"
        return
      }
      got=$(awk 'NR > 2 { sub(/:/, " "); if ($1 != "lo") n += $2 } END { printf "%d", n }' "$proc/$pid/net/dev" 2>/dev/null)
      [ -n "$got" ] || {
        echo "unknown: its traffic could not be read"
        return
      }
      bytes=$((bytes + got))
      ;;
    esac
  done
  was=$(cat "$state/$p.sample" 2>/dev/null)
  put "$state/$p.sample" "$now $cpu $bytes"
  # shellcheck disable=SC2086
  set -- $was
  [ "$#" = 3 ] && [ "$now" -gt "$1" ] && [ "$cpu" -ge "$2" ] && [ "$bytes" -ge "$3" ] || {
    echo "started"
    return
  }
  span=$((now - $1))
  percent=$(((cpu - $2) / 10000 / span))
  got=$(((bytes - $3) * 60 / span))
  [ "$percent" -ge "$SLEEP_CPU" ] && {
    echo "cpu: $percent% of one processor"
    return
  }
  [ "$got" -ge "$SLEEP_NET" ] && echo "traffic: $((got / 1024)) KiB a minute"
  return 0
}

# What held the pod in the last SLEEP_AFTER seconds: a line for each kind of use, with how many looks found it and the
# last one's words, the most frequent first.
uses() { # pod
  awk -v since="$((now - SLEEP_AFTER))" '
    $1 > since { why = $0; sub(/^[0-9]+ /, "", why); kind = why; if (kind !~ /^job:/) sub(/:.*/, "", kind); n[kind]++; last[kind] = why }
    END { for (k in n) print n[k] " " last[k] }' "$state/$1.uses" 2>/dev/null | sort -k1,1nr -k2 | head -n 5
}

# ---- the two moves, each under the pod's own lock (the one every verb takes) ----
lock() { # pod seconds
  exec 9>"$SLEEP_BASE/containers/.$1.lock"
  flock -w "$2" 9
}
to_sleep() { # pod why
  p="$1"
  lock "$p" 0 || {
    log "$p: a verb is at work on it, so it stays awake"
    return 0
  }
  jq -e '.phase != "tearing-down"' "$(record "$p")" >/dev/null 2>&1 || return 0
  names=$(working "$p" | cut -d' ' -f2 | sort -u | tr '\n' ' ')
  [ -n "$names" ] || return 0
  put "$state/$p.asleep" "$now $names"
  # shellcheck disable=SC2086
  if compose "$p" stop $names >/dev/null 2>&1 9>&-; then
    log "$p: asleep ($2); stopped $names"
    waker_start "$p"
  else
    # Half stopped is not asleep: what was running runs again, and the next look tries again.
    # shellcheck disable=SC2086
    compose "$p" start $names >/dev/null 2>&1 9>&- || true
    forget "$p" asleep
    used "$p" "started"
    log "$p: could not be stopped, so it stays awake"
    return 1
  fi
}
wake() { # pod why
  p="$1"
  lock "$p" 600 || {
    log "$p: another verb held it for ten minutes, not woken"
    return 1
  }
  [ -f "$state/$p.asleep" ] || return 0
  names=$(rest "$state/$p.asleep")
  # The listener gave its ports back before it called this; for anybody else it has to go first.
  case "$2" in ssh | web) ;; *) waker_stop "$p" ;; esac
  # shellcheck disable=SC2086
  if compose "$p" start $names >/dev/null 2>&1 9>&- || compose "$p" up -d --no-recreate $names >/dev/null 2>&1 9>&-; then
    now=$(date -u +%s)
    used "$p" "woken: $2"
    forget "$p" asleep sample would
    log "$p: awake ($2)"
  else
    log "$p: did not wake ($2): compose could not start $names"
    return 1
  fi
}

# Whether its person wrote to an agent of theirs since the pod went to sleep: the gateway's answer to the capability the
# pod itself holds (compose.env, root's alone), which goes to curl on its input and never on a command line. No gateway,
# an older one or no answer is a no, and the next look asks again.
asked() { # pod
  [ "$SLEEP_ASK" = 1 ] || return 1
  for f in "$SLEEP_BASE/containers/$1"/*/compose.env; do grep -q '^FACTORY_BROKER_SECRET=' "$f" 2>/dev/null && break; done
  held() { sed -n "s/^FACTORY_BROKER_$1='\\([^\"\\\\]*\\)'\$/\\1/p" "$f" 2>/dev/null | head -n 1; }
  url=$(held URL)
  [ -n "$url" ] && [ -n "$(held SECRET)" ] || return 1
  url="${url%%\?*}"
  ago=$({
    printf 'header = "%s"\n' "authorization: Bearer $(held SECRET)" "x-factory-subject: $(held SUBJECT)" "x-factory-repos: $(held REPOS)"
    [ -z "$(held EXPIRY)" ] || printf 'header = "x-factory-expiry: %s"\n' "$(held EXPIRY)"
    [ -z "$(held ACCESS_SECRET)" ] || printf 'header = "%s"\n' "CF-Access-Client-Id: $(held ACCESS_ID)" "CF-Access-Client-Secret: $(held ACCESS_SECRET)"
  } | curl -fsS -m 10 --config - "${url%/git-credential}/asked" 2>/dev/null | jq -r '.ago_s // empty | floor' 2>/dev/null)
  case "$ago" in '' | *[!0-9]*) return 1 ;; esac
  [ "$ago" -lt "$((now - $(first "$state/$1.asleep")))" ]
}

# Whether the schedule starts this pod now: once a day, in the hour after its time.
starts_now() {
  [ -n "$SLEEP_START" ] || return 1
  day=$(LC_ALL=C TZ="$SLEEP_ZONE" date +%a | tr '[:upper:]' '[:lower:]')
  today=$(TZ="$SLEEP_ZONE" date +%F)
  case " $SLEEP_DAYS " in *" $day "*) ;; *) return 1 ;; esac
  at=$(TZ="$SLEEP_ZONE" date -d "$today $SLEEP_START" +%s) || return 1
  [ "$now" -ge "$at" ] && [ "$now" -lt "$((at + 3600))" ] && [ "$(cat "$state/$1.woken" 2>/dev/null)" != "$today" ] || return 1
  put "$state/$1.woken" "$today"
}

look() { # pod
  p="$1"
  # No `net`: the pod is closed or being removed. Nothing here starts it, and nothing listens for it.
  if [ -z "$(net_pid "$p")" ]; then
    waker_stop "$p"
    forget "$p" sample
    return 0
  fi
  if [ -f "$state/$p.asleep" ]; then
    if [ -n "$(working "$p")" ]; then
      # Somebody started it another way, or a wake is under way: it is awake once that ends.
      (lock "$p" 0 && waker_stop "$p" && forget "$p" asleep && used "$p" "started")
    elif starts_now "$p"; then
      (wake "$p" schedule)
    elif asked "$p"; then
      (wake "$p" "a message to its agent")
    # Under the lock: a verb that starts the pod has released it by then, or waits until this is done.
    else (lock "$p" 0 && [ -f "$state/$p.asleep" ] && waker_start "$p"); fi
    return 0
  fi
  [ -n "$(working "$p")" ] || return 0
  why=$(in_use "$p")
  starts_now "$p" && why="${why:-the start of the day}"
  if [ -n "$why" ] || [ ! -f "$state/$p.last" ]; then
    # The watch's answer to "was that right?": how long after it would have slept somebody came back, and how.
    [ -f "$state/$p.would" ] && log "$p: in use again $(((now - $(first "$state/$p.would")) / 60)) minutes after it would have slept ($why)"
    forget "$p" would
    used "$p" "${why:-started}"
    {
      awk -v since="$((now - SLEEP_AFTER))" '$1 > since' "$state/$p.uses" 2>/dev/null
      echo "$now ${why:-started}"
    } >"$state/$p.uses.tmp"
    mv -f "$state/$p.uses.tmp" "$state/$p.uses"
    return 0
  fi
  idle=$((now - $(first "$state/$p.last")))
  [ "$idle" -ge "$SLEEP_AFTER" ] || return 0
  was="idle for $((idle / 60)) minutes; last: $(rest "$state/$p.last")"
  if [ "$SLEEP_MODE" = stop ]; then
    (to_sleep "$p" "$was")
  elif [ ! -f "$state/$p.would" ]; then
    put "$state/$p.would" "$now"
    log "$p: would sleep now (watching only): $was"
  fi
}

# The server itself, where stopping it ends its bill (`sync.sleep.server`): every pod asleep for a quarter of an hour,
# nobody signed in to the host, no verb at work.
server() {
  [ "$SLEEP_SERVER" = 1 ] && [ "$SLEEP_MODE" = stop ] || return 0
  any=0
  for p in $(pods); do
    [ -n "$(net_pid "$p")" ] || continue
    any=1
    since=$(first "$state/$p.asleep")
    [ "$since" -gt 0 ] && [ "$((now - since))" -ge 900 ] && [ "$(first "$state/$p.keep")" -le "$now" ] || return 0
    (lock "$p" 0) || return 0
  done
  [ "$any" = 1 ] && [ "$(cut -d. -f1 "$proc/uptime")" -ge 900 ] || return 0
  pgrep -f '^sshd(-session)?: [^ ]+@' >/dev/null 2>&1 && return 0
  log "every pod is asleep: the server stops itself (hq host wake starts it)"
  sync
  $SLEEP_POWEROFF
}

mkdir -p "$state"
touch "$dir/log"
case "${1:-}" in
  tick)
    exec 8>"$dir/tick.lock"
    flock -n 8 || exit 0
    docker info >/dev/null 2>&1 || exit 0
    # A pod that was removed leaves nothing behind.
    for f in "$state"/*; do
      [ -f "$f" ] || continue
      f=$(basename "$f")
      p="${f%.*}"
      [ -f "$(record "$p")" ] || {
        waker_stop "$p"
        forget "$p" "${f##*.}"
      }
    done
    for p in $(pods); do look "$p"; done
    server
    # The last lines are kept.
    if [ "$(wc -l <"$dir/log" 2>/dev/null || echo 0)" -gt 4000 ]; then tail -n 2000 "$dir/log" >"$dir/log.tmp" && mv -f "$dir/log.tmp" "$dir/log"; fi
    ;;
  sleep) to_sleep "$2" "asked for" ;;
  wake) wake "$2" "${3:-asked for}" ;;
  keep) if [ "$3" = 0 ]; then forget "$2" keep; else put "$state/$2.keep" "$((now + $3))"; fi ;;
  off) for p in $(pods); do
    (wake "$p" "sleep is off")
    waker_stop "$p"
  done ;;
  release)
    waker_stop "$2"
    # One that runs already is not in use for being looked after: a sync that starts nothing leaves its idle time as it is.
    if [ -f "$state/$2.asleep" ] || [ ! -f "$state/$2.last" ] || [ -z "$(working "$2")" ]; then
      forget "$2" asleep sample would
      used "$2" "started"
    fi
    ;;
  report)
    for p in $(pods); do
      s=awake
      [ -f "$state/$p.asleep" ] && s=asleep
      [ -n "$(net_pid "$p")" ] || s=closed
      jq -cn --arg pod "$p" --arg user "$(jq -r .user "$(record "$p")")" --arg state "$s" \
        --argjson last "$(first "$state/$p.last")" --arg why "$(rest "$state/$p.last")" \
        --argjson since "$(first "$state/$p.asleep")" --argjson keep "$(first "$state/$p.keep")" --argjson now "$now" \
        --argjson after "$([ "$SLEEP_MODE" = stop ] && echo "$SLEEP_AFTER" || echo 0)" \
        --arg uses "$(uses "$p")" \
        --arg log "$(grep -F " $p: " "$dir/log" 2>/dev/null | tail -n 5)" \
        '{pod: $pod, user: $user, state: $state, now: $now, last: $last, why: $why, since: $since, keep: $keep, after: $after, uses: ($uses | split("\n") | map(select(. != ""))), log: ($log | split("\n") | map(select(. != "")))}'
    done
    ;;
  *)
    echo "usage: pod-sleep.sh tick | sleep <pod> | wake <pod> [<why>] | keep <pod> <seconds> | release <pod> | report | off" >&2
    exit 2
    ;;
esac
