#!/bin/sh
# agent-msg (Antigravity plugin): run a script with Node 26 or newer.
# Checks ~/.agent-msg/antigravity/node-path first, then PATH in PATH order,
# then /opt/homebrew/bin/node, then /usr/local/bin/node.
# Prepends ~/.agent-msg/antigravity/gcloud-dir to PATH when present so
# GUI-launched Antigravity chats can find gcloud. Uses exec so the parent PID
# (language_server vs agy) is preserved.
want=26
cr=$(printf '\r')

read_first_line() {
  line=""
  [ -f "$1" ] || return 1
  IFS= read -r line < "$1" 2>/dev/null || [ -n "$line" ] || return 1
  while case "$line" in *"$cr") line=${line%"$cr"} ;; *) false ;; esac; do :; done
  [ -n "$line" ] || return 1
  return 0
}

major() {
  v=$("$1" -v 2>/dev/null) || return 1
  v=${v#v}
  echo "${v%%.*}"
}

prepend_gcloud() {
  [ -n "${HOME:-}" ] || return 0
  if read_first_line "${HOME}/.agent-msg/antigravity/gcloud-dir"; then
    case "$line" in
      /*)
        if [ -d "$line" ]; then
          if [ -n "${PATH:-}" ]; then
            PATH="${line}:${PATH}"
          else
            PATH="${line}"
          fi
          export PATH
        fi
        ;;
    esac
  fi
}

run() {
  node=$1
  shift
  [ -f "$node" ] && [ -x "$node" ] || return 0
  m=$(major "$node") || return 0
  case "$m" in ''|*[!0-9]*) return 0 ;; esac
  [ "$m" -ge "$want" ] || return 0
  prepend_gcloud
  exec "$node" "$@"
}

if [ -n "${HOME:-}" ]; then
  if read_first_line "${HOME}/.agent-msg/antigravity/node-path"; then
    case "$line" in
      /*) run "$line" "$@" ;;
    esac
  fi
fi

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

echo "agent-msg: no Node $want or newer found (looked in node-path, PATH, /opt/homebrew/bin, /usr/local/bin)" >&2
exit 127
