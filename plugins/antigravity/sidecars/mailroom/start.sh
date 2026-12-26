#!/bin/sh
# heyfleet (Antigravity sidecar): run the mailroom on the system Node 26
# recorded by `heyfleet setup --harness antigravity` (docs/design.md "Each plugin").
# Off under any ORCA_ variable (including unknown, empty and non-shell names)
# except the computer-use launch variables: ORCA_COMPUTER_*, ORCA_APP_VERSION,
# ORCA_USER_DATA_PATH and ORCA_WSL_HOSTS_GATE_STATE (checked before reading
# ~/.heyfleet). Keep this rule aligned with core/orca-env.js.

if /usr/bin/env | /usr/bin/grep -E '^ORCA_[^=]*=' | /usr/bin/grep -qvE '^(ORCA_COMPUTER_[^=]*|ORCA_APP_VERSION|ORCA_USER_DATA_PATH|ORCA_WSL_HOSTS_GATE_STATE)='; then
  exit 0
fi

cr=$(printf '\r')

read_first_line() {
  line=""
  [ -f "$1" ] || return 1
  IFS= read -r line < "$1" 2>/dev/null || [ -n "$line" ] || return 1
  while case "$line" in *"$cr") line=${line%"$cr"} ;; *) false ;; esac; do :; done
  [ -n "$line" ] || return 1
  return 0
}

stop=0
sleep_pid=""
on_stop() {
  stop=1
  if [ -n "$sleep_pid" ]; then
    kill "$sleep_pid" 2>/dev/null || true
  fi
  exit 0
}
trap on_stop TERM INT HUP

logged=0
while :; do
  node_path=""
  if [ -n "${HOME:-}" ] && read_first_line "${HOME}/.heyfleet/antigravity/node-path"; then
    case "$line" in
      /*)
        if [ -f "$line" ] && [ -x "$line" ]; then
          node_path=$line
          break
        fi
        ;;
    esac
  fi
  if [ "$logged" -eq 0 ]; then
    echo "heyfleet antigravity sidecar: not set up yet; run heyfleet setup --harness antigravity" >&2
    logged=1
  fi
  if [ -x /bin/sleep ]; then
    /bin/sleep 5 &
  elif [ -x /usr/bin/sleep ]; then
    /usr/bin/sleep 5 &
  else
    sleep 5 &
  fi
  sleep_pid=$!
  wait "$sleep_pid" 2>/dev/null || true
  sleep_pid=""
  [ "$stop" -eq 0 ] || exit 0
done

if [ -n "${HOME:-}" ] && read_first_line "${HOME}/.heyfleet/antigravity/gcloud-dir"; then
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

exec "$node_path" ./main.js
