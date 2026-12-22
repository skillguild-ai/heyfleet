#!/bin/sh
# agent-msg (Codex plugin): run a script with Node 26 or newer.
# Tries every `node` on PATH in PATH order, then Homebrew's, then
# /usr/local/bin's, and runs the first whose major version is 26 or more.
# Args, stdin, stdout and the exit code pass through.
want=26

major() {
  v=$("$1" -v 2>/dev/null) || return 1
  v=${v#v}
  echo "${v%%.*}"
}

run() {
  node=$1
  shift
  [ -f "$node" ] && [ -x "$node" ] || return 0
  m=$(major "$node") || return 0
  case "$m" in ''|*[!0-9]*) return 0 ;; esac
  [ "$m" -ge "$want" ] || return 0
  exec "$node" "$@"
}

old_ifs=$IFS
set -f
IFS=:
for dir in ${PATH:-}; do
  IFS=$old_ifs
  set +f
  [ -n "$dir" ] || dir=.
  run "$dir/node" "$@"
  set -f
  IFS=:
done
IFS=$old_ifs
set +f
run /opt/homebrew/bin/node "$@"
run /usr/local/bin/node "$@"

echo "agent-msg: no Node $want or newer found (looked on PATH, /opt/homebrew/bin, /usr/local/bin)" >&2
exit 127
