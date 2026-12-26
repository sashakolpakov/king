const { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, shell } = require('electron');
const fs = require('node:fs/promises');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { X509Certificate } = require('node:crypto');
const https = require('node:https');

if (process.env.KINGRT_DESKTOP_SMOKE === '1' && process.env.KINGRT_DESKTOP_SMOKE_DATA) {
  app.setPath('userData', process.env.KINGRT_DESKTOP_SMOKE_DATA);
}

const dashboardFile = path.join(__dirname, 'dashboard.html');
const dashboardURL = pathToFileURL(dashboardFile).href;
let window;
let host;
let quitting = false;
let operation = Promise.resolve();
let settings = { port: 8080, httpsPort: 8443 };
let state = { status: 'starting', message: 'Starting your local call server…', localURL: '', lanURLs: [], certificateFingerprint: '', settings };

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (window?.isMinimized()) window.restore();
    window?.show();
    window?.focus();
  });
  app.whenReady().then(launch).catch(async error => {
    console.error(error);
    await enqueue(stopHost).catch(failure => console.error('Host cleanup failed:', failure));
    app.exit(1);
  });
}

function publish(update) {
  state = { ...state, ...update, settings: { ...settings } };
  if (window && !window.isDestroyed()) window.webContents.send('kingrt:state', state);
  return state;
}

function port(value, fallback) {
  const number = Number(value ?? fallback);
  if (!Number.isInteger(number) || number < 1 || number > 65535) throw new Error('Ports must be whole numbers between 1 and 65535.');
  return number;
}

function validSettings(value) {
  const next = { port: port(value.port, 8080), httpsPort: port(value.httpsPort, 8443) };
  if (next.port === next.httpsPort) throw new Error('HTTP and HTTPS need different ports.');
  return next;
}

function enqueue(callback) {
  const result = operation.then(callback);
  operation = result.catch(() => {});
  return result;
}

function errorMessage(error) {
  if (error.code === 'EADDRINUSE' && error.syscall === 'bind') return `UDP discovery port ${error.port || process.env.KINGRT_STUN_PORT} is already in use. Change KINGRT_STUN_PORT or set KINGRT_LOCAL_STUN=0, then start again.`;
  if (error.code === 'EADDRINUSE') return `Port ${error.port || `${settings.port} or ${settings.httpsPort}`} is already in use. Stop the other server or change the ports below, then start again.`;
  if (error.code === 'EACCES') return 'The operating system refused this port. Choose ports above 1023 and start again.';
  return error.message || String(error);
}

async function stopHost() {
  const previous = host;
  host = undefined;
  if (previous) await previous.stop();
}

async function createDesktopHost(ports, runtime) {
  const { createHost } = await import(pathToFileURL(path.join(__dirname, '..', 'server', 'host.mjs')).href);
  return createHost({ ...ports, host: '0.0.0.0', dataDir: path.join(app.getPath('userData'), 'tls'),
    stun: process.env.KINGRT_LOCAL_STUN !== '0', stunPort: Number(process.env.KINGRT_STUN_PORT ?? 0),
    ...runtime, ...(app.isPackaged ? { requireKingExtension: true, socketRuntime: 'king' } : {}),
  });
}

async function startHost(nextSettings, temporary = false) {
  // Reject invalid input before interrupting an active call server.
  if (temporary && (host || state.status !== 'error' || !state.portConflict)) {
    throw new Error('Temporary ports are available only after a port conflict.');
  }
  // Let the OS allocate both ports at bind time, without a check-then-bind race.
  const next = temporary ? { port: 0, httpsPort: 0 } : validSettings(nextSettings || settings);
  try {
    const runtime = require('./runtime.cjs').resolvePhpRuntime({ packaged: app.isPackaged, resourcesPath: process.resourcesPath });
    publish({ status: 'starting', message: 'Starting your local call server…', localURL: '', lanURLs: [], portConflict: false });
    if (!temporary) {
      await stopHost();
      settings = next;
      await fs.writeFile(path.join(app.getPath('userData'), 'settings.json'), JSON.stringify(settings, null, 2));
    }
    host = await createDesktopHost(next, runtime);
    await host.start();
    if (process.env.KINGRT_DESKTOP_SMOKE === '1') console.log(`KINGRT_DESKTOP_PHP_CHILD ${JSON.stringify({ pid: host.php?.pid, ...host.php?.address() })}`);
    const httpPort = host.address().port;
    const httpsPort = host.address('https').port;
    const publicCertificate = await fs.readFile(path.join(app.getPath('userData'), 'tls', 'ca.pem'));
    return publish({
      status: 'running',
      message: temporary
        ? `Using temporary ports ${httpPort} (HTTP) and ${httpsPort} (HTTPS). Share the new invites. Your saved ports will return on restart.`
        : 'Your server is ready. Keep this window open while people are in the call.',
      localURL: `http://localhost:${httpPort}/`,
      lanURLs: host.lanAddresses.map(address => `https://${address}:${httpsPort}/`),
      certificateFingerprint: new X509Certificate(publicCertificate).fingerprint256,
    });
  } catch (error) {
    await stopHost().catch(() => {});
    return publish({ status: 'error', message: errorMessage(error), localURL: '', lanURLs: [],
      portConflict: error.code === 'EADDRINUSE' && error.syscall === 'listen' });
  }
}

function roomURL(base, room) {
  if (typeof room !== 'string' || !/^[a-zA-Z0-9_-]{1,80}$/.test(room)) throw new Error('Use 1–80 letters, numbers, hyphens or underscores for the room.');
  const url = new URL(base);
  url.searchParams.set('room', room.toLowerCase());
  return url.href;
}

function linkFor(payload = {}) {
  if (state.status !== 'running') throw new Error('Start the server first.');
  const index = Number(payload.lanIndex);
  const base = payload.kind === 'lan' && Number.isInteger(index) ? state.lanURLs[index] : state.localURL;
  if (!base) throw new Error('This network address is no longer available.');
  return roomURL(base, payload.room);
}

function registerIPC(channel, handler) {
  ipcMain.handle(channel, async (event, payload) => {
    if (event.sender !== window?.webContents || event.senderFrame?.url !== dashboardURL) throw new Error('Unrecognized dashboard.');
    return handler(payload);
  });
}

async function launch() {
  await fs.mkdir(app.getPath('userData'), { recursive: true });
  try {
    settings = validSettings(JSON.parse(await fs.readFile(path.join(app.getPath('userData'), 'settings.json'), 'utf8')));
  } catch { /* First launch or an invalid local settings file uses defaults. */ }
  let startupError;
  try {
    settings = validSettings({ port: process.env.KINGRT_PORT || settings.port, httpsPort: process.env.KINGRT_HTTPS_PORT || settings.httpsPort });
  } catch (error) {
    startupError = error;
  }
  publish({});
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    { label: 'KingRT', submenu: [{ role: 'about' }, { type: 'separator' }, { role: 'quit' }] },
    { role: 'editMenu' },
    { label: 'Window', submenu: [{ role: 'minimize' }, { role: 'zoom' }] },
  ]));
  window = new BrowserWindow({
    width: 900, height: 780, minWidth: 600, minHeight: 620,
    show: process.env.KINGRT_DESKTOP_SMOKE !== '1',
    title: 'KingRT Host', backgroundColor: '#121219',
    icon: path.join(__dirname, 'assets', 'icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true, nodeIntegration: false, sandbox: true,
    },
  });
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', event => event.preventDefault());
  window.webContents.session.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  registerIPC('kingrt:get-state', () => state);
  registerIPC('kingrt:start', payload => enqueue(() => startHost(payload)));
  registerIPC('kingrt:free-ports', () => enqueue(() => startHost(undefined, true)));
  registerIPC('kingrt:stop', () => enqueue(async () => {
    publish({ status: 'stopping', message: 'Disconnecting the call server…' });
    try {
      await stopHost();
      return publish({ status: 'stopped', message: 'Server stopped. You can start it again below.', localURL: '', lanURLs: [] });
    } catch (error) {
      return publish({ status: 'error', message: errorMessage(error), localURL: '', lanURLs: [] });
    }
  }));
  registerIPC('kingrt:open', payload => shell.openExternal(linkFor(payload)));
  registerIPC('kingrt:copy', payload => {
    const link = linkFor(payload);
    clipboard.writeText(link);
    return { link, copied: clipboard.readText() === link };
  });
  registerIPC('kingrt:certificate', async () => {
    if (!state.certificateFingerprint) throw new Error('Start the server once to create a guest certificate.');
    const certificate = new X509Certificate(await fs.readFile(path.join(app.getPath('userData'), 'tls', 'ca.pem')));
    const result = await dialog.showSaveDialog(window, {
      title: 'Export public guest certificate',
      defaultPath: path.join(app.getPath('downloads'), 'KingRT-host-certificate.cer'),
      filters: [{ name: 'Public certificate', extensions: ['cer'] }],
    });
    if (result.canceled || !result.filePath) return { canceled: true };
    await fs.writeFile(result.filePath, certificate.raw);
    return { canceled: false };
  });
  registerIPC('kingrt:quit', () => app.quit());
  await window.loadFile(dashboardFile);
  if (startupError) {
    publish({ status: 'error', message: `Invalid KINGRT_PORT or KINGRT_HTTPS_PORT: ${errorMessage(startupError)} Choose valid ports below to start.` });
    return;
  }
  await enqueue(() => startHost());
  if (process.env.KINGRT_DESKTOP_SMOKE === '1') {
    // This runs the real packaged entry point, including TLS and local assets.
    if (state.status !== 'running') throw new Error(state.message);
    const response = await fetch(`${state.localURL}health`);
    if (!response.ok) throw new Error(`Host smoke check failed: ${response.status}`);
    const health = await response.json();
    if (health.runtime !== 'php' || (app.isPackaged && health.kingExtensionUsed !== true) || !host.php?.pid) throw new Error('The packaged host is not using the bundled native King PHP control plane.');
    console.log(`KINGRT_DESKTOP_PHP_OK ${host.php.pid} ${health.kingExtensionUsed === true ? 'king-native' : 'source-streams'}`);
    const ca = await fs.readFile(path.join(app.getPath('userData'), 'tls', 'ca.pem'));
    await new Promise((resolve, reject) => {
      const request = https.get({ hostname: 'localhost', port: host.address('https').port, path: '/health', ca }, result => {
        result.resume();
        if (result.statusCode === 200) resolve();
        else reject(new Error(`HTTPS host smoke check failed: ${result.statusCode}`));
      });
      request.on('error', reject);
    });
    for (const asset of ['/', '/icon.svg', '/icons.svg', '/pin.svg', '/twilight.svg', '/style.css', '/src/app.js', '/src/device-picker.js', '/src/rooms.js', '/src/mesh.js', '/src/media.js', '/src/packet.js', '/src/media-kinds.js', '/src/codecs/opus.js', '/src/codecs/king-audio-codec.js', '/src/codecs/king-video.js', '/src/codecs/wlvc-worker.js', '/src/security/gossip.js', '/src/security/session.js', '/src/security/core.js', '/src/kingrt/iibin-wasm.js', '/src/kingrt/gossip.js', '/codecs/iibin/iibin.wasm', '/codecs/wlvc.js', '/src/audio-worklet.js', '/shared/topology.mjs']) {
      const assetResponse = await fetch(new URL(asset, state.localURL));
      if (!assetResponse.ok || !(await assetResponse.text()).length) throw new Error(`Missing packaged browser asset: ${asset}`);
    }
    const config = await (await fetch(new URL('/api/config', state.localURL))).json();
    if (config.protocol !== 'kingrt-php-iibin' || config.codecs?.video !== 'wlvc_wasm' || config.codecs?.audio !== 'opus' || config.protectedMediaRequired !== true) throw new Error('Packaged host does not advertise the original King codec/protocol stack.');
    for (const asset of ['/codecs/wlvc.wasm', '/codecs/iibin/iibin.wasm']) {
      const wasmResponse = await fetch(new URL(asset, state.localURL));
      if (!wasmResponse.ok || wasmResponse.headers.get('content-type') !== 'application/wasm' || !WebAssembly.validate(await wasmResponse.arrayBuffer())) throw new Error(`Packaged WASM module is missing or invalid: ${asset}`);
    }
    const discoveryPort = host.stunAddress()?.port;
    if (!discoveryPort) throw new Error('Packaged host did not start local UDP discovery.');
    const packet = Buffer.alloc(20);
    packet.writeUInt16BE(0x0001, 0); packet.writeUInt32BE(0x2112a442, 4);
    require('node:crypto').randomFillSync(packet.subarray(8));
    await new Promise((resolve, reject) => {
      const client = require('node:dgram').createSocket('udp4');
      let finished = false;
      const finish = error => {
        if (finished) return; finished = true; clearTimeout(timer);
        try { client.close(); } catch {}
        if (error) reject(error); else resolve();
      };
      const timer = setTimeout(() => finish(new Error('Bundled UDP discovery did not respond.')), 3000);
      client.once('error', finish);
      client.once('message', reply => {
        if (finished) return;
        finish(reply.length >= 32 && reply.readUInt16BE(0) === 0x0101 && reply.readUInt32BE(4) === 0x2112a442 && reply.subarray(8, 20).equals(packet.subarray(8)) &&
          reply.readUInt16BE(20) === 0x0020 && reply.readUInt16BE(22) === 8 && reply[25] === 1 && (reply.readUInt16BE(26) ^ 0x2112) === client.address().port
          ? null : new Error('Bundled UDP discovery returned an invalid binding response.'));
      });
      try { client.send(packet, discoveryPort, '127.0.0.1'); } catch (error) { finish(error); }
    });
    console.log('KINGRT_DESKTOP_DISCOVERY_BINDING_OK');
    const dashboardState = await window.webContents.executeJavaScript('window.kingrtHost.state()');
    if (dashboardState.status !== 'running') throw new Error('Dashboard could not read the running host state.');
    const copied = await window.webContents.executeJavaScript('window.kingrtHost.copy({ kind: "local", room: "smoke" })');
    if (new URL(copied.link).searchParams.get('room') !== 'smoke') throw new Error('Dashboard did not create the requested room invite.');
    console.log(`KINGRT_DESKTOP_CLIPBOARD_AVAILABLE ${copied.copied}`);
    if (process.env.KINGRT_DESKTOP_AUDIT === '1') await auditLifecycle();
    console.log(`KINGRT_DESKTOP_DISCOVERY_OK ${host.stunAddress()?.port}`);
    console.log(`KINGRT_DESKTOP_SMOKE_OK ${state.localURL}`);
    app.quit();
  }
}

async function auditLifecycle() {
  const net = require('node:net');
  const invoke = source => window.webContents.executeJavaScript(source);
  const originalFingerprint = state.certificateFingerprint;
  const invalidRejected = await invoke(`window.kingrtHost.start({ port: 0, httpsPort: ${settings.httpsPort} }).then(() => false, () => true)`);
  if (!invalidRejected || state.status !== 'running' || !(await fetch(`${state.localURL}health`)).ok) throw new Error('Invalid settings interrupted the active host.');
  for (const name of ['port', 'httpsPort']) {
    const stopped = await invoke('window.kingrtHost.stop()');
    if (stopped.status !== 'stopped') throw new Error('Dashboard stop did not stop the coordinator.');
    const blocker = net.createServer();
    await new Promise((resolve, reject) => blocker.once('error', reject).listen(settings[name], '0.0.0.0', resolve));
    try {
      const failed = await invoke(`window.kingrtHost.start(${JSON.stringify(settings)})`);
      if (failed.status !== 'error' || !failed.message.includes('already in use')) throw new Error(`Occupied ${name} did not produce an actionable error (${failed.status}: ${failed.message}).`);
      const temporary = await invoke('window.kingrtHost.useFreePorts()');
      if (temporary.status !== 'running' || temporary.certificateFingerprint !== originalFingerprint ||
          new URL(temporary.localURL).port !== String(host.address().port) ||
          temporary.lanURLs.some(link => new URL(link).port !== String(host.address('https').port)) ||
          !(await fetch(`${temporary.localURL}health`)).ok) throw new Error(`Could not recover from occupied ${name} with free ports.`);
      await invoke('window.kingrtHost.stop()');
    } finally {
      await new Promise(resolve => blocker.close(resolve));
    }
    const recovered = await invoke(`window.kingrtHost.start(${JSON.stringify(settings)})`);
    if (recovered.status !== 'running' || recovered.certificateFingerprint !== originalFingerprint) throw new Error(`Host recovery from occupied ${name} failed or changed the certificate authority.`);
  }
  console.log('KINGRT_DESKTOP_LIFECYCLE_OK invalid-settings-preserved-host,http-conflict-recovered,https-conflict-recovered,ca-persisted');
}

app.on('window-all-closed', () => app.quit());
app.on('before-quit', event => {
  if (quitting) return;
  event.preventDefault();
  quitting = true;
  enqueue(stopHost).finally(() => app.quit());
});
