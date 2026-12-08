#!/usr/bin/env bash
# Install or update the raw log collectors on squire, as the host user.
# Usage: install-host.sh
set -euo pipefail
host_home="$(getent passwd "$(id -u)" | cut -d: -f6)"
config="$host_home/.config"
manager=(systemctl --user --machine="$(id -un)@.host")
base="$host_home/.local/share/beeline-log-walk"
checkout="$base/token-checkout"
if [ ! -d "$checkout/.git" ]; then
  git clone --quiet --depth 1 --branch main https://github.com/lunchboxfortwo/beeline.git "$checkout"
fi
git -C "$checkout" fetch --quiet origin main
git -C "$checkout" checkout --quiet --detach FETCH_HEAD
mkdir -p "$base/raw" "$config/systemd/user"
units=(beeline-log-collector@{beeline-server,beeline-free-agents,beeline-voice-livekit}.service)
for unit in "${units[@]}"; do
  install -m 0644 "$checkout/packages/scripts/log-walk/systemd/beeline-log-collector@.service" "$config/systemd/user/$unit"
done
"${manager[@]}" enable --force --no-reload "${units[@]}"
"${manager[@]}" daemon-reload
"${manager[@]}" restart "${units[@]}"
