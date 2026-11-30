# Android emulator Host MCP

The agent connects to the public stdio gateway through a Unix socket. Each gateway process advertises a fresh random challenge. On a tool call, Beeline checks the active command's ordinary MCP grant and signs a receipt for that challenge, agent identity, resource and tool. The gateway checks the signature, expiry, allowed agent and replay before opening the private broker connection. Closing the gateway releases its lease.

Raw ADB and the broker listen on filesystem sockets in a directory owned by the dedicated system account. The only ADB listener exposed by the broker to agents is the per-lease loopback proxy. Agent programs that learn another active proxy address can use it on a shared loopback network. Treat proxy addresses as capabilities.

## Provision the control plane

Use an Ed25519 key pair dedicated to resource-call receipts. Configure the Beeline **server** service through its secret manager with `BEELINE_RESOURCE_SIGNING_KEY` (base64-encoded DER PKCS#8 private key). Configure the host with the matching public key. Keep the signing key exclusively in the server deployment. Synchronize the clocks on the server and host.

On the emulator host, deploy the reviewed workspace and its dependencies to root-owned `/opt/beeline` and a supported Node runtime (22 or newer) to `/usr/bin/node`. Agent accounts must have read-only access to this installation. Install `socat` for the stdio connection. Run these provisioning commands as the host administrator from the package directory.

```sh
set -eu
getent passwd beeline-emulator >/dev/null ||
  useradd --system --user-group --create-home --home-dir /var/lib/beeline-emulator --shell /usr/sbin/nologin beeline-emulator
install -d -m 0755 /etc/beeline
install -m 0644 systemd/beeline-emulator.conf /etc/tmpfiles.d/
systemd-tmpfiles --create /etc/tmpfiles.d/beeline-emulator.conf
install -m 0644 systemd/*.socket systemd/*.service /etc/systemd/system/
systemctl daemon-reload
```

Create root-owned `/etc/beeline/emulator-verifier.conf` with these public values. Use the exact agent public identities provisioned for this machine (comma-separated hex strings). An empty or malformed allowlist prevents gateway startup.

```ini
BEELINE_RESOURCE_PUBLIC_KEY=<base64 DER SubjectPublicKeyInfo>
EMULATOR_AGENT_IDS=<agent public identity>
```

## Move an existing ADB service

Drain both lanes and confirm their owners have ended their captures. Set `adb_unit` to the active **system** service that owns the running ADB server and `adb_binary` to the absolute installed platform-tools binary. The dedicated account needs an operator-authorized device identity and access to the existing emulator transports. The operator manages that identity outside agent homes. Stop here if ADB is unmanaged or its unit is inactive.

```sh
set -eu
: "${adb_unit:?Set the existing ADB system service name}"
: "${adb_binary:?Set the absolute ADB binary path}"
systemctl is-active --quiet "$adb_unit"
install -d -m 0755 "/etc/systemd/system/$adb_unit.d"
cat > "/etc/systemd/system/$adb_unit.d/beeline-listener.conf" <<UNIT
[Service]
User=beeline-emulator
Group=beeline-emulator
Environment=HOME=/var/lib/beeline-emulator
UMask=0077
ExecStart=
ExecStart="$adb_binary" -L localfilesystem:/run/beeline-emulator-private/adb.sock nodaemon server
UNIT
systemctl daemon-reload
systemctl try-restart "$adb_unit"
test -S /run/beeline-emulator-private/adb.sock
systemctl enable --now adb-deny.socket beeline-emulator-broker.socket beeline-emulator-mcp.socket
systemctl is-active adb-deny.socket beeline-emulator-broker.socket beeline-emulator-mcp.socket
```

Remove any prior user-unit installation of the broker and deny listener during the drained window. Check `ss -ltnp` for old raw TCP ADB listeners before returning lanes to work. The system units reserve the default ADB port to prevent bare clients from creating a local server. The broker's idle timeout defaults to (15) minutes.

Add this entry to the operator's `~/.config/beeline/host-mcp.json`, preserving existing entries. Every harness uses the ordinary resource facade.

```json
{"mcpServers":{"android-emulator":{"command":"/usr/bin/socat","args":["STDIO","UNIX-CONNECT:/run/beeline-emulator-mcp.sock"],"beeline_route":"host"}}}
```

## Verify from an agent shell

As an agent without a grant, each of the following commands must fail at connect time with permission denied. Confirm the corresponding sockets exist as the service owner first. The public gateway permits discovery and rejects a lease without a signed receipt. A bare adb command must also fail.

```sh
socat - UNIX-CONNECT:/run/beeline-emulator-private/adb.sock
socat - UNIX-CONNECT:/run/beeline-emulator-private/control.sock
```

Request the ordinary MCP grant and call `lease` through the harness. Use the returned environment to run `adb devices` and confirm exactly the leased serial appears, then release it. Keep agents drained if either private socket is reachable or the lease cannot be verified.

The integration fixture can also exercise the agent side under bubblewrap with an isolated mock ADB backend and an ephemeral test signing key.

```sh
TEST_EMULATOR_ISOLATION=1 TEST_ADB_CLIENT="$(command -v adb)" node --test broker.test.mjs
```

In a disposable root-run Linux fixture, the same command runs the agent client as UID (65534) and exercises the service directory permissions directly. The unprivileged variant uses a private mount for the two backend sockets. Both variants use the public gateway and the same loopback proxy.
