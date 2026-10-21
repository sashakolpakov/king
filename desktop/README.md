# KingRT installers

The release layout includes the browser assets, original WLVC WASM, Electron's Node runtime, a private PHP CLI with sodium, the original native King extension and a host dashboard. PHP scripts and native binaries live outside ASAR so the real PHP process can read and execute them. Packaged startup requires the checksum-sealed native runtime; it cannot fall back to PHP streams or a PHP installation on `PATH`.

The existing Mac ARM64 0.3.0 ZIP from commit `eafbf4a907359339c42dbb3310d9f388575e019b` is superseded. It contains the former adaptive quality policy, which produced severe visual artifacts in the real-call replay. Its earlier native startup, signature and installer-integrity checks do not validate the requested fixed ancient-codec path. Current packaging is on hold until that path and its visual quality are checked, then rebuilt. Status is recorded in `test-results/packaging-proof.json`; historical checks are preserved in `test-results/superseded-adaptive-quality/`.

The replacement source uses fixed compiled WLVC 320×192, quality 60, three DWT levels, native keyframe interval eight and a 12 fps schedule. Automatic quality/bitrate/frame-rate policy is removed; no transport compression was added. Native codec sources and WASM are unchanged. New one/three-participant fidelity checks passed across all six app paths (minimum 33.05 dB PSNR, 11.66 rendered fps and 24.987 real audio blocks/s), including controls and recovery. Those checks preceded the current audio/CPU update. Current source replaces the extra audio DSP/16 kHz PCM path with fixed native browser Opus and reduces redundant processing; 134 offline checks pass, while current browser quality and CPU verification is blocked by the execution environment. No fixed-profile ten-peer result or rebuilt package is claimed.

The previous installers use the superseded browser codec implementation and are archived under `dist/legacy-browser-codecs/`; they do not contain the restored PHP/King stack. Windows remains blocked on an actual native King port and a complete app-local PHP/VC runtime; the upstream extension uses POSIX calls and has no `config.w32`. Linux and Intel Mac native builds require their target runners and have not been built or executed for 0.3.0.

## Install and host

| System | Package | Installation |
| --- | --- | --- |
| macOS Apple silicon | Existing ZIP superseded | Await fixed-codec validation and a rebuilt package. |
| macOS Intel | Not built for 0.3.0 | Requires a native x64 runtime and execution check. |
| Windows | Blocked for 0.3.0 | Requires a real native King port and verified runtime before NSIS packaging. |
| Linux / Debian / Ubuntu | Not built for 0.3.0 | AppImage and DEB targets require a native build, ABI/dependency audit and execution check. |

Choose `arm64` for Apple silicon and ARM computers; choose `x64` (also called `amd64` or `x86_64` in Linux package names) for Intel / AMD computers. Open KingRT and select **Open my call in browser**. Set a room name, then copy an invite for guests on the same network. Keep the host window open; closing it stops the coordinator. Allow the application through the firewall on your trusted private network.

Local calling uses `http://localhost:8080`, which browsers permit for camera access. Guest links use HTTPS on port 8443. Each installation creates its own persistent local certificate; guests must trust its public certificate to use camera and microphone reliably. The dashboard exports a public `.cer` certificate through a save dialog; private keys are excluded. See the repository README for certificate installation steps and connectivity limits.

Port conflicts appear in the dashboard. Change the HTTP and HTTPS ports under **Server settings** and select **Start / apply settings**. These settings persist between launches. `KINGRT_PORT` and `KINGRT_HTTPS_PORT` override saved ports when launching from a shell.

Advanced network configuration also applies to desktop launches: `KINGRT_LOCAL_STUN=0` disables the local UDP discovery service, and `KINGRT_STUN_PORT=3478` selects a fixed UDP port for a firewall rule. The default `0` chooses a free UDP port. Set these environment variables when launching KingRT from a shell.

The dashboard exposes network addresses and starts or stops the coordinator. Media and microphone permissions belong to the system browser. Quitting disconnects signaling and releases the ports. Windows uninstallation preserves local settings and certificates; remove the application's user data directory if you need to reset the host identity.

## Build

From the repository root, with Node 24 and a Unix C/C++ build toolchain, Autoconf, Automake, Libtool, pkg-config, Bison, re2c, Perl, curl development headers and tar installed:

```sh
npm ci
node desktop/runtime/prepare.cjs --extract
bash desktop/runtime/build-unix.sh
bash desktop/runtime/build-king-unix.sh
node --test desktop/runtime.test.cjs
npm run desktop
npm run dist -- --mac --arm64 --publish never
node desktop/smoke.cjs --packaged
node desktop/audit.cjs
node desktop/verify-installers.cjs
node desktop/checksums.cjs
```

The preparation scripts download only checksum-pinned official PHP, libsodium and OpenSSL archives. Compilation and installation stay in `.kingrt/`; they do not install system packages. Two compiler jobs are used by default. `KINGRT_BUILD_JOBS` changes that bound. PHP and King target macOS 13; sodium and OpenSSL are linked statically. `build-king-unix.sh` extracts the original King commit and applies only the recorded patches in `server/php/native/provenance.json`, then runs the actual PHP executable with sodium and King loaded before sealing the runtime. Source archives, licenses, source revision, patches, native dependency information and per-file hashes are recorded with the staged runtime.

Both `npm start` and `npm run desktop` automatically select `.kingrt/runtime/<platform>-<arch>/php-runtime`. `KINGRT_RUNTIME_DIR` selects another verified runtime for the same platform and architecture. Missing, changed or stale native artifacts stop startup. `KINGRT_SOCKET_RUNTIME=streams` explicitly selects the development/test PHP-streams adapter in source launches only; it does not exercise native King sockets and cannot override a packaged release.

Build native installers on the target OS. Unix targets are `--mac --arm64`, `--mac --x64`, `--linux --x64` and `--linux --arm64`. Windows x64 packaging is gated on an actual sealed PHP+sodium+King runtime; a PHP ZIP alone does not satisfy this requirement. Output is in `dist/`. Installer checksums cover only final distributable files. The build hook rejects absent runtimes, the wrong architecture, stale native patches, changed bytes and macOS deployment targets above 13.

The build wrapper resolves electron-builder's pinned native 7-Zip bundle, accepts either its `7za` or `7zz` executable name, and passes the actual path to the builder. This avoids depending on a system 7-Zip installation.

The **KingRT installers** Actions workflow prepares and builds the native runtime on each Unix target runner before packaging. It runs protocol and native socket tests, launches the packaged host, checks PHP/King health and browser assets, validates the original WASM module, exchanges a local UDP discovery request, checks shutdown, and uploads installers with SHA-256 checksums. Its Windows job deliberately fails until a verified native runtime exists. The workflow has not been run for this implementation. Trigger it manually or push a version tag matching `package.json`; it uploads workflow artifacts and does not publish a GitHub release. Runner labels follow the [GitHub-hosted runner reference](https://docs.github.com/en/actions/reference/runners/github-hosted-runners).

`node desktop/audit.cjs` compares unpacked application sources byte for byte, checks production dependencies, rejects private keys and legacy application directories, validates the sealed PHP/King manifest and extracted PHP head, and writes `test-results/packaging-proof.json`. `node desktop/verify-installers.cjs` compares the ASAR plus every extracted PHP script, native runtime file, license and provenance record inside each installer against that audited application. This detects stale installers after source changes; it cannot prove another operating system can install or run them. Set `KINGRT_DESKTOP_AUDIT=1` when running the smoke test to also exercise invalid settings, both occupied ports, recovery and certificate persistence. The smoke test reports clipboard availability separately, because an unattended session may not have a system clipboard.

The default builds have no verified publisher: Windows installers are unsigned, and macOS apps use an ad-hoc signature that seals the app's contents without an Apple Developer ID. Windows SmartScreen and macOS Gatekeeper may show publisher or trust warnings; checksums only prove artifact integrity against a separately trusted checksum. Public distribution requires publisher certificates, Windows signing, and Apple Developer ID signing / notarization. No signing credentials are embedded. Set `KINGRT_MAC_SIGN_IDENTITY` to a configured Developer ID identity to enable hardened runtime and publisher signing; configure notarization separately before public distribution. The default CI workflow verifies the ad-hoc macOS signature.

## Release acceptance

The automated smoke check proves packaged coordinator startup and shutdown. Before distributing a version, also verify these user flows on clean Windows, macOS and Linux machines:

1. Install without developer tools or separate Node/PHP runtimes. Open the installed shortcut, confirm native King is used, and open a browser call.
2. Trust the public host certificate on a second device; join using a copied LAN invite and verify bidirectional camera and microphone.
3. Join ten browser participants and test joins, departures and a peer connection failure. Verify the other participants continue calling.
4. Start a second host instance; confirm the existing dashboard gains focus. Occupy a configured port, verify the actionable error, then change the port and start successfully.
5. Close KingRT, confirm both ports close, relaunch it and confirm the certificate identity and settings persist. Uninstall using the platform's normal app removal process.

The checked-in icons are generated from vector geometry by `desktop/generate-icons.py` (developer-only dependency: Pillow). Icon regeneration is not part of installation or the release build.
