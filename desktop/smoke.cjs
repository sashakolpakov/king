// Verify the actual Electron entry point exits cleanly after starting both listeners.
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');

const root = path.resolve(__dirname, '..');
const packaged = process.argv.includes('--packaged');
const arch = process.arch;
const outputDir = path.resolve(root, process.env.KINGRT_AUDIT_DIR || 'dist');
const candidates = process.platform === 'darwin'
  ? [`mac${arch === 'arm64' ? '-arm64' : ''}/KingRT.app/Contents/MacOS/KingRT`]
  : process.platform === 'win32'
    ? [`win${arch === 'arm64' ? '-arm64' : ''}-unpacked/KingRT.exe`]
    : [`linux${arch === 'arm64' ? '-arm64' : ''}-unpacked/kingrt`];

async function availablePort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => server.listen(0, '127.0.0.1', resolve).once('error', reject));
  const result = server.address().port;
  await new Promise(resolve => server.close(resolve));
  return result;
}

async function main() {
  const binary = packaged
    ? candidates.map(candidate => path.join(outputDir, candidate)).find(candidate => fs.existsSync(candidate))
    : require('electron');
  if (!binary) throw new Error(`Packaged application missing. Expected ${candidates.join(' or ')}`);
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'kingrt-desktop-smoke-'));
  let httpPort = await availablePort();
  let httpsPort = await availablePort();
  while (httpsPort === httpPort) httpsPort = await availablePort();
  const args = packaged ? [] : [path.join(__dirname, 'main.cjs')];
  args.push(`--user-data-dir=${profile}`);
  const env = { ...process.env, KINGRT_DESKTOP_SMOKE: '1', KINGRT_DESKTOP_SMOKE_DATA: profile, KINGRT_PORT: String(httpPort), KINGRT_HTTPS_PORT: String(httpsPort) };
  delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(binary, args, { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  child.stdout.on('data', chunk => { output += chunk; process.stdout.write(chunk); });
  child.stderr.on('data', chunk => { output += chunk; process.stderr.write(chunk); });
  const timer = setTimeout(() => { child.kill(); }, 60000);
  try {
    const code = await new Promise((resolve, reject) => { child.once('error', reject); child.once('exit', resolve); });
    if (code !== 0 || !output.includes('KINGRT_DESKTOP_SMOKE_OK')) throw new Error(`Electron smoke failed (exit ${code}).`);
    // Quit must release both listeners, not just close the dashboard.
    const phpChildren = [...output.matchAll(/^KINGRT_DESKTOP_PHP_CHILD (.+)$/gm)].map(match => JSON.parse(match[1]));
    if (!phpChildren.length || phpChildren.some(child => !Number.isInteger(child.pid) || child.pid <= 0 || (packaged && child.socketRuntime !== 'king'))) throw new Error('The host did not prove an actual native PHP child process.');
    for (const child of phpChildren) {
      try { process.kill(child.pid, 0); }
      catch (error) { if (error.code === 'ESRCH') continue; throw error; }
      throw new Error(`PHP child ${child.pid} survived application shutdown.`);
    }
    const ports = [...new Set([httpPort, httpsPort, ...phpChildren.flatMap(child => [child.port, child.websocketPort]).filter(Boolean)])];
    await Promise.all(ports.map(listenPort => new Promise((resolve, reject) => {
      const probe = net.createServer();
      probe.once('error', reject);
      probe.listen(listenPort, '127.0.0.1', () => probe.close(resolve));
    })));
    const discoveryPort = Number(/KINGRT_DESKTOP_DISCOVERY_OK (\d+)/.exec(output)?.[1]);
    if (!discoveryPort) throw new Error('Packaged host did not verify UDP discovery.');
    await new Promise((resolve, reject) => {
      const probe = require('node:dgram').createSocket('udp4');
      probe.once('error', error => { try { probe.close(); } catch {} reject(error); });
      probe.bind(discoveryPort, '127.0.0.1', () => probe.close(resolve));
    });
    console.log('Desktop host served HTTP/HTTPS, original WASM assets and UDP discovery, then stopped its PHP children and released every listener on quit.');
  } finally {
    clearTimeout(timer);
    fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
