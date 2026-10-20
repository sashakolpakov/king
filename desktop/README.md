# KingRT installers

The installer includes the coordinator, browser assets, Electron's Node runtime and a host dashboard. People joining the call only need a browser. It runs without a separate Node installation, Docker or PHP.

## Install and host

| System | Package | Installation |
| --- | --- | --- |
| Windows | `KingRT-<version>-win-<arch>.exe` | Run the setup wizard. It offers a per-user install, installation directory and shortcuts. |
| macOS | `.dmg` or `.zip` | Open the disk image and drag KingRT into Applications. For ZIP, extract it and move `KingRT.app` into Applications. |
| Linux | `KingRT-<version>-linux-<arch>.AppImage` | Make it executable, then run it. AppImage may require your distribution's FUSE compatibility package. |
| Debian / Ubuntu | `KingRT-<version>-linux-<arch>.deb` | Install using your software manager or `sudo apt install ./KingRT-*.deb`. |

Choose `arm64` for Apple silicon and ARM computers; choose `x64` (also called `amd64` or `x86_64` in Linux package names) for Intel / AMD computers. Open KingRT and select **Open my call in browser**. Set a room name, then copy an invite for guests on the same network. Keep the host window open; closing it stops the coordinator. Allow the application through the firewall on your trusted private network.

Local calling uses `http://localhost:8080`, which browsers permit for camera access. Guest links use HTTPS on port 8443. Each installation creates its own persistent local certificate; guests must trust its public certificate to use camera and microphone reliably. The dashboard exports a public `.cer` certificate through a save dialog; private keys are excluded. See the repository README for certificate installation steps and connectivity limits.

Port conflicts appear in the dashboard. Change the HTTP and HTTPS ports under **Server settings** and select **Start / apply settings**. These settings persist between launches. `KINGRT_PORT` and `KINGRT_HTTPS_PORT` override saved ports when launching from a shell.

Advanced network configuration also applies to desktop launches: `KINGRT_LOCAL_STUN=0` disables the local UDP discovery service, and `KINGRT_STUN_PORT=3478` selects a fixed UDP port for a firewall rule. The default `0` chooses a free UDP port. Set these environment variables when launching KingRT from a shell.

The dashboard exposes network addresses and starts or stops the coordinator. Media and microphone permissions belong to the system browser. Quitting disconnects signaling and releases the ports. Windows uninstallation preserves local settings and certificates; remove the application's user data directory if you need to reset the host identity.

## Build

From the repository root, with Node 24 installed:

```sh
npm ci
npm run desktop
npm run dist -- --mac --arm64 --publish never
node desktop/smoke.cjs --packaged
node desktop/audit.cjs
node desktop/verify-installers.cjs
node desktop/checksums.cjs
```

Build native installers on the target OS. Substitute `--win --x64`, `--win --arm64`, `--mac --x64`, `--linux --x64` or `--linux --arm64` as appropriate. Output is in `dist/`. Installer checksums cover only final distributable files.

The build wrapper resolves electron-builder's pinned native 7-Zip bundle, accepts either its `7za` or `7zz` executable name, and passes the actual path to the builder. This avoids depending on a system 7-Zip installation.

The **KingRT installers** Actions workflow builds all six OS / architecture combinations, runs coordinator tests, launches each packaged host, checks its HTTP and HTTPS health endpoints, verifies browser assets and dashboard access, exchanges a local UDP discovery binding request, verifies TCP and UDP listeners are released when it quits, and uploads installers with SHA-256 checksums. Trigger it manually or push a version tag matching `package.json`. It uploads workflow artifacts; it does not publish a GitHub release.

`node desktop/audit.cjs` compares each unpacked application's runtime files byte for byte against the current sources, checks production dependencies, rejects bundled private keys or legacy application directories, and writes `test-results/packaging-proof.json`. `node desktop/verify-installers.cjs` also extracts each distributable's embedded application archive and matches its hash to the audited runtime. This detects stale installers after source changes; it cannot prove another operating system can install or run them. Set `KINGRT_DESKTOP_AUDIT=1` when running the smoke test to also exercise invalid settings, both occupied ports, recovery and certificate persistence. The smoke test reports clipboard availability separately, because an unattended session may not have a system clipboard.

The default builds have no verified publisher: Windows installers are unsigned, and macOS apps use an ad-hoc signature that seals the app's contents without an Apple Developer ID. Windows SmartScreen and macOS Gatekeeper may show publisher or trust warnings; checksums only prove artifact integrity against a separately trusted checksum. Public distribution requires publisher certificates, Windows signing, and Apple Developer ID signing / notarization. No signing credentials are embedded. Set `KINGRT_MAC_SIGN_IDENTITY` to a configured Developer ID identity to enable hardened runtime and publisher signing; configure notarization separately before public distribution. The default CI workflow verifies the ad-hoc macOS signature.

## Release acceptance

The automated smoke check proves packaged coordinator startup and shutdown. Before distributing a version, also verify these user flows on clean Windows, macOS and Linux machines:

1. Install without developer tools or a separate Node runtime. Open the installed shortcut and open a browser call.
2. Trust the public host certificate on a second device; join using a copied LAN invite and verify bidirectional camera and microphone.
3. Join ten browser participants and test joins, departures and a peer connection failure. Verify the other participants continue calling.
4. Start a second host instance; confirm the existing dashboard gains focus. Occupy a configured port, verify the actionable error, then change the port and start successfully.
5. Close KingRT, confirm both ports close, relaunch it and confirm the certificate identity and settings persist. Uninstall using the platform's normal app removal process.

The checked-in icons are generated from vector geometry by `desktop/generate-icons.py` (developer-only dependency: Pillow). Icon regeneration is not part of installation or the release build.
