#!/usr/bin/env bash
# Tries the merge cases that are hard for sync: two devices change the same
# place in one org file while they cannot see each other.
#
# Every case runs the same way: both devices start from the same text, the
# joining device goes offline, each side makes its own edit, the joining
# device comes back, and the merged text is printed with a checksum.
#
#   On one machine (two processes, no questions asked):
#     crates/p2p/trial.sh local [case...]
#
#   On two machines (`inkeri-p2p share <file>` already running on the first):
#     second machine:  crates/p2p/trial.sh joiner <id> [case...]
#     first machine:   crates/p2p/trial.sh sharer <case>     (when asked)
#
#   crates/p2p/trial.sh show      print the file and its checksum
#   crates/p2p/trial.sh cases     list the cases
#
# The file is $NOTES (default ~/notes.org). The two-machine run OVERWRITES it
# with test text, so use a throwaway file.

set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
BIN="${INKERI_P2P:-$ROOT/target/debug/inkeri-p2p}"
NOTES="${NOTES:-$HOME/notes.org}"
ALL="1 2 3 4 5"

BASELINE='#+TITLE: Notes
#+AUTHOR: Your Name

* Tasks
- [ ] first task
* Notes
Some text under notes.
* Scratch
A line that one side deletes.
'

title() {
  case "$1" in
    1) echo "different places" ;;
    2) echo "same line, different words" ;;
    3) echo "same word replaced by both" ;;
    4) echo "one deletes a line, the other adds to it" ;;
    5) echo "both insert a source block at the same place" ;;
    *) echo "unknown case $1" >&2; exit 2 ;;
  esac
}

describe() { # case side
  case "$1$2" in
    1joiner) echo "adds a task under * Tasks" ;;
    1sharer) echo "changes the #+AUTHOR value" ;;
    2joiner) echo "renames * Notes to * Ideas" ;;
    2sharer) echo "adds :work: to the * Notes line" ;;
    3joiner) echo "renames * Tasks to * Chores" ;;
    3sharer) echo "renames * Tasks to * Todo" ;;
    4joiner) echo "deletes the last line" ;;
    4sharer) echo "adds words to the end of the last line" ;;
    5joiner) echo "inserts a source block after 'Some text under notes.'" ;;
    5sharer) echo "inserts a different source block at the same place" ;;
  esac
}

# Applies one side's edit. The new text replaces the file in one step, so a
# running inkeri-p2p never reads half of it.
edit() { # case side file
  local program
  case "$1$2" in
    1joiner) program='print; print "- [ ] added by the joiner\n" if /^\* Tasks$/' ;;
    1sharer) program='s/^(#\+AUTHOR:) .*/$1 Someone Else/; print' ;;
    2joiner) program='s/^\* Notes$/* Ideas/; print' ;;
    2sharer) program='s/^\* Notes$/* Notes :work:/; print' ;;
    3joiner) program='s/^\* Tasks$/* Chores/; print' ;;
    3sharer) program='s/^\* Tasks$/* Todo/; print' ;;
    4joiner) program='print unless /^A line that one side deletes/' ;;
    4sharer) program='s/^(A line that one side deletes\.)$/$1 Plus words from the sharer./; print' ;;
    5joiner) program='print; print "#+begin_src sh\necho from the joiner\n#+end_src\n" if /^Some text under notes/' ;;
    5sharer) program='print; print "#+begin_src python\nprint(\"from the sharer\")\n#+end_src\n" if /^Some text under notes/' ;;
    *) echo "unknown case $1" >&2; exit 2 ;;
  esac
  perl -ne "$program" "$3" > "$3.trial"
  mv "$3.trial" "$3"
}

put() { # file text
  printf '%s' "$2" > "$1.trial"
  mv "$1.trial" "$1"
}

show() { # file
  echo "----------------------------------------"
  cat "$1"
  echo "----------------------------------------"
  echo "checksum: $(cksum < "$1")"
}

# Waits until the file has not changed for `quiet` seconds.
settle() { # file quiet limit
  local last="" now same=0 waited=0
  while [ "$waited" -lt "$3" ]; do
    now="$(cksum < "$1" 2>/dev/null || true)"
    if [ "$now" = "$last" ]; then
      same=$((same + 1))
      [ "$same" -ge "$2" ] && return 0
    else
      same=0
      last="$now"
    fi
    sleep 1
    waited=$((waited + 1))
  done
  return 1
}

wait_for_line() { # log pattern limit
  local waited=0
  while ! grep -q "$2" "$1" 2>/dev/null; do
    sleep 1
    waited=$((waited + 1))
    if [ "$waited" -ge "$3" ]; then
      echo "timed out waiting for '$2'; log:" >&2
      cat "$1" >&2
      return 1
    fi
  done
}

need_binary() {
  if [ ! -x "$BIN" ]; then
    echo "building inkeri-p2p…"
    (cd "$ROOT" && cargo build -p inkeri-p2p)
  fi
}

PIDS=""
cleanup() {
  for pid in $PIDS; do
    kill -INT "$pid" 2>/dev/null || true
  done
  wait 2>/dev/null || true
}
trap cleanup EXIT

JOIN_PID=""
start_join() { # file id log
  : > "$3"
  "$BIN" join "$1" "$2" > "$3" 2>&1 &
  JOIN_PID=$!
  PIDS="$PIDS $JOIN_PID"
  wait_for_line "$3" "^connected" 60
}

stop_join() {
  kill -INT "$JOIN_PID" 2>/dev/null || true
  wait "$JOIN_PID" 2>/dev/null || true
}

announce() { # case
  echo
  echo "== Case $1: $(title "$1")"
  echo "   joiner $(describe "$1" joiner)"
  echo "   sharer $(describe "$1" sharer)"
}

run_local() {
  need_binary
  local dir a b id
  dir="$(mktemp -d)"
  a="$dir/sharer/notes.org"
  b="$dir/joiner/notes.org"
  mkdir -p "$dir/sharer" "$dir/joiner"
  put "$a" "$BASELINE"
  "$BIN" share "$a" > "$dir/share.log" 2>&1 &
  PIDS="$PIDS $!"
  wait_for_line "$dir/share.log" "^sharing" 60
  id="$(sed -n 's/^this device: //p' "$dir/share.log")"
  start_join "$b" "$id" "$dir/join.log"
  local failed=0
  for n in "$@"; do
    announce "$n"
    put "$b" "$BASELINE"
    local waited=0
    until [ "$(cat "$a")" = "$(cat "$b")" ] && [ "$(cat "$a")" = "$(printf '%s' "$BASELINE")" ]; do
      sleep 1
      waited=$((waited + 1))
      [ "$waited" -ge 30 ] && { echo "the starting text did not sync" >&2; exit 1; }
    done
    stop_join
    edit "$n" joiner "$b"
    edit "$n" sharer "$a"
    sleep 2 # let the sharer record its edit while the joiner is away
    start_join "$b" "$id" "$dir/join.log"
    settle "$b" 3 60 || true
    settle "$a" 2 60 || true
    show "$b"
    if cmp -s "$a" "$b"; then
      echo "both sides have the same text: yes"
    else
      echo "both sides have the same text: NO"
      echo "sharer has:"
      show "$a"
      failed=1
    fi
  done
  echo
  echo "files kept in $dir"
  return "$failed"
}

run_joiner() { # id case...
  need_binary
  local id="$1"
  shift
  if pgrep -f "inkeri-p2p join" > /dev/null; then
    echo "inkeri-p2p join is already running; stop it with Ctrl-C first." >&2
    exit 1
  fi
  if [ ! -f "$NOTES.inkeri/note.automerge" ]; then
    echo "$NOTES has not been joined yet; run this once first, then stop it:" >&2
    echo "  $BIN join $NOTES $id" >&2
    exit 1
  fi
  local log
  log="$(mktemp)"
  echo "This overwrites $NOTES on both machines with test text."
  printf "Press Enter to go on, Ctrl-C to stop. "
  read -r _
  start_join "$NOTES" "$id" "$log"
  for n in "$@"; do
    announce "$n"
    put "$NOTES" "$BASELINE"
    sleep 4 # the starting text reaches the other machine
    stop_join
    edit "$n" joiner "$NOTES"
    echo
    echo "This machine is offline and has made its edit."
    echo "On the other machine run:"
    echo "    crates/p2p/trial.sh sharer $n"
    printf "then press Enter here. "
    read -r _
    start_join "$NOTES" "$id" "$log"
    settle "$NOTES" 3 60 || echo "the file is still changing" >&2
    show "$NOTES"
    echo "Compare with what the other machine printed."
  done
  stop_join
  echo
  echo "Done. Sync is stopped on this machine; start join again to carry on."
}

run_sharer() { # case
  local n="$1"
  if [ "$(cat "$NOTES")" != "$(printf '%s' "$BASELINE")" ]; then
    echo "$NOTES is not the starting text for a case." >&2
    echo "Is 'inkeri-p2p share $NOTES' running, and has the other machine got to its prompt?" >&2
    exit 1
  fi
  announce "$n"
  edit "$n" sharer "$NOTES"
  local mine waited=0
  mine="$(cksum < "$NOTES")"
  echo
  echo "Edit made. Now press Enter on the other machine; waiting for the merge…"
  while [ "$(cksum < "$NOTES")" = "$mine" ]; do
    sleep 1
    waited=$((waited + 1))
    if [ "$waited" -ge 300 ]; then
      echo "nothing arrived in 5 minutes" >&2
      exit 1
    fi
  done
  settle "$NOTES" 2 30 || true
  show "$NOTES"
}

command="${1:-}"
[ $# -gt 0 ] && shift
case "$command" in
  local)
    # shellcheck disable=SC2086
    [ $# -gt 0 ] || set -- $ALL
    run_local "$@"
    ;;
  joiner)
    [ $# -ge 1 ] || { echo "usage: trial.sh joiner <id> [case...]" >&2; exit 2; }
    id="$1"
    shift
    # shellcheck disable=SC2086
    [ $# -gt 0 ] || set -- $ALL
    run_joiner "$id" "$@"
    ;;
  sharer)
    [ $# -eq 1 ] || { echo "usage: trial.sh sharer <case>" >&2; exit 2; }
    run_sharer "$1"
    ;;
  show)
    show "$NOTES"
    ;;
  cases)
    for n in $ALL; do
      echo "$n  $(title "$n")"
      echo "     joiner $(describe "$n" joiner); sharer $(describe "$n" sharer)"
    done
    ;;
  *)
    sed -n '2,20p' "$0" | sed 's/^# \{0,1\}//'
    exit 2
    ;;
esac
