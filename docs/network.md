# Connecting devices

Run KingRT on the host computer. On that computer, `http://localhost:8080`
supports microphone/camera because browsers treat loopback as secure.
`localhost` in a link always means the computer opening that link; send guests
the **HTTPS LAN link** from the desktop dashboard or server output instead.

## Local HTTPS

The host generates a persistent local certificate authority and a signed server
certificate. Source launches store them in `.kingrt/tls`; desktop launches use
the platform application-data folder. Private keys stay on the host. Copy only
`ca.pem` to guest devices, or download `/certificate.pem` from the host and
verify its SHA-256 fingerprint directly with the host owner. The dashboard and
`/api/config` display this fingerprint. Importing a CA grants it authority to
identify websites on that device; trust only a host you control or know.

The browser setup page at `/setup.html` provides Windows, macOS and Linux/Firefox
import steps. After trusting the CA, restart your browser and open
`https://HOST-LAN-IP:8443/?room=YOUR-ROOM`. Certificates cover the host IPs present
at startup; restart the host after its network address changes. The server leaf
is renewed automatically while the CA remains stable.

For a public hostname or an existing trusted local CA, configure your own PEMs:

```sh
KINGRT_TLS_CERT=/path/fullchain.pem KINGRT_TLS_KEY=/path/key.pem npm start
```

Certificate trust and microphone permissions are separate. Do not disable browser
security or share private key files. Remove the local CA from guest trust stores
when you stop using the host.

## Firewalls and networks

Allow inbound TCP 8080 (HTTP/setup) and 8443 (HTTPS/signaling) on the host's private
network. Browsers negotiate peer UDP connectivity independently of those ports.
Guest Wi-Fi isolation, a VPN, or a firewall blocking peer UDP can prevent calls.
Start with all participants on the same LAN.

The host also runs a small local UDP STUN Binding service. It reports a browser's
source address to that browser, which helps policies that suppress private host
ICE candidates. It never carries call media, provides TURN allocations, or
contacts an outside service. By default the operating system chooses its port;
the host advertises that port to participants and source launches print it.
Allow the host application's UDP traffic on the private network. To use a fixed
firewall rule, set `KINGRT_STUN_PORT=3478` and allow that UDP port. Set
`KINGRT_LOCAL_STUN=0` to disable this service. These variables apply to both the
terminal server and desktop app when launched from a shell. STUN cannot override a browser
policy that blocks all direct UDP, or bypass Wi-Fi client isolation.

For participants outside your LAN, use a reachable HTTPS hostname and forward its
signaling port to the host. Set `KINGRT_ICE_SERVERS` to a JSON array of STUN
discovery entries when needed. STUN discovers addresses and carries no media.
KingRT enforces peer-only media: TURN URLs are rejected at startup and by the
browser, and relay candidates are excluded from both trickle ICE and SDP.
No external discovery service is enabled by default.

```sh
KINGRT_ICE_SERVERS='[{"urls":"stun:YOUR-STUN-HOST:3478"}]' npm start
```

Other settings: `KINGRT_PORT` (8080), `KINGRT_HTTPS_PORT` (8443), `KINGRT_HOST`
(`0.0.0.0`), `KINGRT_DATA_DIR` (certificate directory). Admitted browsers receive
the configured STUN entries; TURN credentials are not supported.

The head excludes failed pairs and assigns alternate peer routes. A pair that
has not opened its data channel within 30 seconds requests repair. Failed pairs
stay excluded for one minute by default so other attempts can complete before a
retry. A participant can receive media through other participants without a
direct connection to every origin. The reachable links must support a connected
overlay within the four-neighbor cap. A participant with no usable peer link
for 45 seconds sees an explicit connection failure and can try another network.
The head continues coordinating the remaining participants. No infrastructure
media fallback is attempted.

## Connection diagnostic

Open `/connection-test.html?room=route-check` on the guest and press Start. It
runs a bounded test with generated silent audio and moving video. Another test
peer must use that room to measure delivery. Camera and microphone access is
requested only when the explicit device-comparison option is selected. The page
shows local candidate counts, selected transport, delivery counters, and a
downloadable report without SDP, candidate addresses, or captured media.

## Host lifecycle

Closing the desktop app or pressing Ctrl+C in the terminal disconnects the room.
If the host restarts, clients retry signaling with backoff and rejoin with new
participant IDs. A failed neighbor is excluded temporarily; the host sends
reciprocal replacement assignments. Small rooms retry the original pair after a
cooldown because there is no alternate peer route.
