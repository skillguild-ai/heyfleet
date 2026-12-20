#!/bin/sh
# agent-msg (Antigravity plugin): run a script with Node 26 or newer.
# Checks ~/.agent-msg/antigravity/node-path first, then PATH, then
# /opt/homebrew/bin/node, then /usr/local/bin/node. Uses exec so the parent
# PID (language_server vs agy) is preserved.
want=26

major() {
  v=$("$1" -v 2>/dev/null) || return 1
  v=${v#v}
  echo "${v%%.*}"
}

run() {
  node=$1
  shift
  [ -x "$node" ] || return 0
  m=$(major "$node") || return 0
  case "$m" in ''|*[!0-9]*) return 0 ;; esac
  [ "$m" -ge "$want" ] || return 0
  exec "$node" "$@"
}

node_file="${HOME}/.agent-msg/antigravity/node-path"
if [ -f "$node_file" ]; then
  recorded=$(head -n 1 "$node_file" 2>/dev/null | tr -d '\r\n')
  [ -n "$recorded" ] && run "$recorded" "$@"
fi

old_ifs=$IFS
IFS=:
for dir in $PATH; do
  IFS=$old_ifs
  [ -n "$dir" ] || dir=.
  run "$dir/node" "$@"
  IFS=:
done
IFS=$old_ifs
run /opt/homebrew/bin/node "$@"
run /usr/local/bin/node "$@"

echo "agent-msg: no Node $want or newer found (looked in node-path, PATH, /opt/homebrew/bin, /usr/local/bin)" >&2
exit 127
