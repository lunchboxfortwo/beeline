#!/usr/bin/env bash
# Run as a user with a running systemd user manager.
set -euo pipefail

template="$(dirname "${BASH_SOURCE[0]}")/systemd/beeline-log-collector@.service"
restart="$(sed -n 's/^Restart=//p' "$template")"
prevent="$(sed -n 's/^RestartPreventExitStatus=//p' "$template")"
manager=(--user --machine="$(id -un)@.host")
unit="beeline-log-collector-test-$$.service"
cleanup() {
  systemctl "${manager[@]}" stop "$unit" >/dev/null 2>&1 || true
  systemctl "${manager[@]}" reset-failed "$unit" >/dev/null 2>&1 || true
}
trap cleanup EXIT

# /dev/full exceeds systemd's credential size limit and fails before ExecStart.
systemd-run "${manager[@]}" --no-block --unit="$unit" \
  --property="Restart=$restart" --property="RestartPreventExitStatus=$prevent" \
  --property=RestartSec=100ms --property=LoadCredential=probe:/dev/full /usr/bin/true

for ((attempt = 0; attempt < 30; attempt++)); do
  if [[ $(systemctl "${manager[@]}" show "$unit" -p ActiveState --value) == failed ]]; then
    break
  fi
  sleep 0.1
done

state="$(systemctl "${manager[@]}" show "$unit" -p ActiveState -p ExecMainStatus -p NRestarts)"
if [[ $state != *'ActiveState=failed'* || $state != *'ExecMainStatus=243'* || $state != *'NRestarts=0'* ]]; then
  printf 'Expected credential setup to fail without a restart.\n%s\n' "$state" >&2
  exit 1
fi
printf 'Credential setup failure stopped the service without restarting it.\n'

# install-host.sh must install, enable and restart every collector from the token template.
stub="$(mktemp -d)"
trap 'cleanup; rm -rf "$stub"' EXIT
mkdir -p "$stub/bin" "$stub/home/.config/beeline-log-walk"
printf 'token\n' > "$stub/home/.config/beeline-log-walk/fly-api-token"
repo="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
cat > "$stub/bin/getent" <<STUB
#!/usr/bin/env bash
printf 'stub:x:%s:%s::%s:/bin/bash\n' "\$(id -u)" "\$(id -g)" "$stub/home"
STUB
cat > "$stub/bin/git" <<STUB
#!/usr/bin/env bash
if [[ \$1 == clone ]]; then
  dest="\${@: -1}"
  mkdir -p "\$dest/.git" "\$dest/packages/scripts/log-walk"
  cp -r "$repo/packages/scripts/log-walk/systemd" "\$dest/packages/scripts/log-walk/"
fi
STUB
printf '#!/usr/bin/env bash\n' > "$stub/bin/flyctl"
printf '#!/usr/bin/env bash\nprintf "%%s\\n" "$*" >> %q\n' "$stub/systemctl.log" > "$stub/bin/systemctl"
chmod +x "$stub/bin/"*
PATH="$stub/bin:$PATH" bash "$repo/packages/scripts/log-walk/install-host.sh"

for app in beeline-server beeline-free-agents beeline-voice-livekit; do
  installed="beeline-log-collector@$app.service"
  if ! cmp -s "$template" "$stub/home/.config/systemd/user/$installed"; then
    printf 'install-host.sh did not install %s from the token template.\n' "$installed" >&2
    exit 1
  fi
  for verb in enable restart; do
    if ! grep -E "^.* $verb .*$installed" "$stub/systemctl.log" >/dev/null; then
      printf 'install-host.sh did not %s %s.\n' "$verb" "$installed" >&2
      exit 1
    fi
  done
done
printf 'install-host.sh installed, enabled and restarted all three collectors.\n'
