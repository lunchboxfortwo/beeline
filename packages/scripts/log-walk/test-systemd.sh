#!/usr/bin/env bash
# Run as a user with a running systemd user manager.
set -euo pipefail

dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
template="$dir/systemd/beeline-log-collector@.service"
restart="$(sed -n 's/^Restart=//p' "$template")"
prevent="$(sed -n 's/^RestartPreventExitStatus=//p' "$template")"
manager=(--user --machine="$(id -un)@.host")
units=("beeline-log-collector-test-auth-$$.service" "beeline-log-collector-test-broker-$$.service")
scratch="$(mktemp -d)"
cleanup() {
  systemctl "${manager[@]}" stop "${units[@]}" >/dev/null 2>&1 || true
  systemctl "${manager[@]}" reset-failed "${units[@]}" >/dev/null 2>&1 || true
  rm -r -- "$scratch"
}
trap cleanup EXIT

grep -Fxq 'Wants=trusty-squire-broker.service' "$template"
grep -Fxq 'Environment=LOG_COLLECT_SQUIRE_SOCKET=%h/.trusty-squire/mcp.sock' "$template"
if grep -Eq '^(LoadCredential|SetCredential|EnvironmentFile)' "$template"; then
  printf 'The collector unit must only need the broker socket.\n' >&2
  exit 1
fi

run_probe() {
  systemd-run "${manager[@]}" --no-block --unit="$1" \
    --property="Restart=$restart" --property="RestartPreventExitStatus=$prevent" \
    --property=RestartSec=150ms /usr/bin/python3 -c 'import sys
sys.exit(int(sys.argv[1]))' "$2"
}
run_probe "${units[0]}" 77
run_probe "${units[1]}" 1
for ((attempt = 0; attempt < 40; attempt++)); do
  auth="$(systemctl "${manager[@]}" show "${units[0]}" -p ActiveState -p ExecMainStatus -p NRestarts)"
  broker="$(systemctl "${manager[@]}" show "${units[1]}" -p NRestarts --value)"
  if [[ $auth == *'ActiveState=failed'* && $broker =~ ^[1-9][0-9]*$ ]]; then
    break
  fi
  sleep 0.1
done
if [[ $auth != *'ActiveState=failed'* || $auth != *'ExecMainStatus=77'* ||
      $auth != *'NRestarts=0'* || ! $broker =~ ^[1-9][0-9]*$ ]]; then
  printf 'Expected authorization to stay failed and broker downtime to retry.\n%s\nBroker restarts: %s\n' \
    "$auth" "$broker" >&2
  exit 1
fi
printf 'systemd retried broker downtime and left authorization failed.\n'

mkdir -p "$scratch/bin" "$scratch/home/.config"
cat >"$scratch/bin/getent" <<STUB
#!/usr/bin/env bash
printf 'stub:x:%s:%s::%s:/bin/bash\n' "\$(id -u)" "\$(id -g)" "$scratch/home"
STUB
cat >"$scratch/bin/git" <<STUB
#!/usr/bin/env bash
if [[ \$1 == clone ]]; then
  dest="\${@: -1}"
  mkdir -p "\$dest/.git" "\$dest/packages/scripts/log-walk"
  cp -r "$dir/systemd" "\$dest/packages/scripts/log-walk/"
fi
STUB
printf '#!/usr/bin/env bash\nprintf "%%s\\n" "$*" >> %q\n' "$scratch/systemctl.log" >"$scratch/bin/systemctl"
chmod +x "$scratch/bin/"*
PATH="$scratch/bin:$PATH" bash "$dir/install-host.sh"

for app in beeline-server beeline-free-agents beeline-voice-livekit; do
  installed="beeline-log-collector@$app.service"
  cmp "$template" "$scratch/home/.config/systemd/user/$installed"
  for verb in enable restart; do
    if ! grep -Eq "^.* $verb .*$installed" "$scratch/systemctl.log"; then
      printf 'install-host.sh did not %s %s.\n' "$verb" "$installed" >&2
      exit 1
    fi
  done
done
printf 'install-host.sh installed, enabled and restarted all three collectors.\n'
