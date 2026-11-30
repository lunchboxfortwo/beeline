# Android emulator Host MCP

On a Linux operator host, systemd socket activation provides a single coordinator across MCP clients. Install workspace dependencies and use a stable checkout path. The stdio server and broker require Node. Only the broker connects to the existing ADB server.

## Operator cutover

Schedule a maintenance window with the owners of both lanes. Drain all captures and stop ADB clients. Keep agents drained until both listener checks below pass. In the existing host ADB service configuration, set its listener argument to `-L tcp:127.0.0.1:5038` in place of its default listener. Apply this through the host's existing service manager during the window. Verify the existing devices are online there. An empty default port alone permits adb clients to start a new server.

From the repository root, install the following user units. The default-port socket reserves the port and rejects every request. Repeating installation writes the same units. Keep the real ADB listener reachable only from the broker's host context through host network policy. The loopback proxy address is a capability for trusted local processes sharing the host network.

```sh
set -eu
units="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
mkdir -p "$units"
cat > "$units/android-emulator.socket" <<'UNIT'
[Socket]
ListenStream=%t/android-emulator.sock
SocketMode=0600
RemoveOnStop=yes
[Install]
WantedBy=sockets.target
UNIT
cat > "$units/android-emulator.service" <<UNIT
[Service]
ExecStart="$(command -v node)" "$PWD/packages/android-emulator-mcp/broker.mjs"
Environment=ANDROID_ADB_SERVER_PORT=5038
UNIT
cat > "$units/adb-deny.socket" <<'UNIT'
[Socket]
ListenStream=127.0.0.1:5037
Accept=yes
[Install]
WantedBy=sockets.target
UNIT
cat > "$units/adb-deny@.service" <<'UNIT'
[Service]
StandardInput=socket
StandardOutput=socket
ExecStart=/usr/bin/printf "FAIL000eLease required"
UNIT
systemctl --user daemon-reload
systemctl --user enable --now adb-deny.socket android-emulator.socket
systemctl --user is-active adb-deny.socket android-emulator.socket
```

Add this entry to the operator's `~/.config/beeline/host-mcp.json`, preserving existing entries. Every harness discovers this file. Substitute absolute Node and checkout paths.

```json
{"mcpServers":{"android-emulator":{"command":"/absolute/path/to/node","args":["/absolute/checkout/packages/android-emulator-mcp/server.mjs"],"beeline_route":"host"}}}
```

With agent ADB environment overrides cleared, verify bare adb fails and the default listener remains owned by systemd. With a lease, check that adb lists exactly the returned serial. Release before resuming captures. If either check fails, keep clients drained while restoring the previous listener configuration. The broker uses port (5037) if its internal port is unspecified. Idle leases expire after (15) minutes by default.
