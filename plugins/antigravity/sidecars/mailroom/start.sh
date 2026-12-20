#!/bin/sh
# agent-msg (Antigravity sidecar): run the mailroom on the system Node 26
# recorded by `agent-msg setup --harness antigravity` (design.md "Each plugin").
# Off under any ORCA_ variable (checked before reading ~/.agent-msg).

if env | grep -q '^ORCA_[^=]*='; then
  exit 0
fi

dir="${HOME}/.agent-msg/antigravity"
node_file="${dir}/node-path"
gcloud_file="${dir}/gcloud-dir"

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
  if [ -f "$node_file" ]; then
    node_path=$(head -n 1 "$node_file" 2>/dev/null | tr -d '\r\n')
  fi
  if [ -n "$node_path" ] && [ -x "$node_path" ]; then
    break
  fi
  if [ "$logged" -eq 0 ]; then
    echo "agent-msg antigravity sidecar: not set up yet; run agent-msg setup --harness antigravity" >&2
    logged=1
  fi
  sleep 5 &
  sleep_pid=$!
  wait "$sleep_pid" 2>/dev/null || true
  sleep_pid=""
  [ "$stop" -eq 0 ] || exit 0
done

if [ -f "$gcloud_file" ]; then
  gcloud_dir=$(head -n 1 "$gcloud_file" 2>/dev/null | tr -d '\r\n')
  if [ -n "$gcloud_dir" ] && [ -d "$gcloud_dir" ]; then
    PATH="${gcloud_dir}:${PATH}"
    export PATH
  fi
fi

exec "$node_path" ./main.js
