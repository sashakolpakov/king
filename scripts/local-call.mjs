import { spawn as spawnProcess, spawnSync } from 'node:child_process';
import { mkdir, writeFile, rename, appendFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const NAMES = ['Sputnik1', 'Sputnik2'];

async function saveMetadata(path, value) {
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.tmp`;
  await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  await rename(temporary, path);
}

function signalOwned(child, signal, platform) {
  if (!child.pid) return;
  try {
    if (platform === 'win32') {
      if (signal === 'SIGKILL') spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore', timeout: 1000 });
      else child.kill(signal);
    }
    else process.kill(-child.pid, signal);
  } catch (error) { if (error.code !== 'ESRCH') throw error; }
}

// Injectable process/file operations let lifecycle tests run without opening a
// browser, binding a socket or signaling any existing process.
export function createLocalCall({ root = ROOT, env = process.env, executable = process.execPath,
  platform = process.platform, spawn = spawnProcess, signal = signalOwned,
  persist = saveMetadata, control = (path, value) => appendFile(path, `${JSON.stringify(value)}\n`),
  output = line => console.log(line), startupTimeoutMs = 30000, stopTimeoutMs = 8000,
} = {}) {
  root = resolve(root);
  const metadataPath = join(root, '.kingrt', 'interactive-two-sputniks.json');
  const entries = [];
  let stopping = false, stopPromise, metadata, metadataWrites = Promise.resolve(), readySettled = false;
  let resolveReady, rejectReady, resolveClosed;
  const ready = new Promise((resolve, reject) => { resolveReady = resolve; rejectReady = reject; });
  const closed = new Promise(resolve => { resolveClosed = resolve; });
  const publish = value => {
    metadata = value;
    metadataWrites = metadataWrites.then(() => persist(metadataPath, value));
    return metadataWrites;
  };
  const rejectStartup = error => { if (!readySettled) { readySettled = true; rejectReady(error); } };
  const killOwned = () => {
    for (const entry of entries) {
      if (platform === 'win32' && entry.exitSeen) continue;
      try { signal(entry.child, platform === 'win32' ? 'SIGKILL' : 'SIGTERM', platform); } catch {}
    }
  };

  async function terminate(entry) {
    if (!entry.child.pid) return;
    // A control-file stop allows the Windows Node process to close its browser
    // and PHP child before the platform's terminating signal is needed.
    if (entry.controlPath) await control(entry.controlPath, { action: entry.label === 'host' ? 'stop' : 'stop-all' }).catch(() => {});
    if (platform !== 'win32') signal(entry.child, 'SIGTERM', platform);
    let timeout;
    const expired = await Promise.race([entry.exited.then(() => false), new Promise(resolve => {
      timeout = setTimeout(() => resolve(true), stopTimeoutMs);
    })]);
    clearTimeout(timeout);
    if (expired) {
      signal(entry.child, 'SIGKILL', platform);
      let hardTimeout;
      await Promise.race([entry.exited, new Promise(resolve => { hardTimeout = setTimeout(resolve, Math.min(1000, stopTimeoutMs)); })]);
      clearTimeout(hardTimeout);
      if (!entry.exitSeen) throw Error(`${entry.label}: owned process did not exit after termination`);
    }
  }

  function stop(reason = 'Stopped by the operator', exitCode = 0) {
    if (stopPromise) return stopPromise;
    stopping = true;
    rejectStartup(new Error(reason));
    stopPromise = (async () => {
      const results = await Promise.allSettled(entries.map(terminate));
      const failures = results.filter(result => result.status === 'rejected');
      if (failures.length) {
        exitCode = 1;
        for (const failure of failures) output(`Cleanup failed: ${String(failure.reason?.message || failure.reason).slice(0, 1000)}`);
      }
      if (metadata) await publish({ ...metadata, status: failures.length ? 'cleanup-failed' : 'stopped', stoppedAt: new Date().toISOString(), stopReason: reason }).catch(() => { exitCode = 1; });
      output(`KingRT local session ${failures.length ? 'cleanup failed' : 'stopped'}. ${reason}`);
      resolveClosed({ exitCode });
    })();
    return stopPromise;
  }

  function startChild(label, script, extraEnv) {
    if (stopping) throw Error('Local session startup was canceled');
    const child = spawn(executable, [join(root, 'scripts', script)], {
      cwd: root, env: { ...env, ...extraEnv }, shell: false,
      stdio: ['ignore', 'pipe', 'pipe'], detached: platform !== 'win32', windowsHide: true,
    });
    let resolveExit;
    const entry = { child, label, tail: '', exited: new Promise(resolve => { resolveExit = resolve; }) };
    entries.push(entry);
    const failed = message => {
      const error = new Error(`${label}: ${message}${entry.tail ? `\n${entry.tail.slice(-2000)}` : ''}`);
      entry.reject?.(error);
      if (!stopping) { rejectStartup(error); void stop(error.message, 1); }
    };
    child.once('error', error => { entry.exitSeen = true; resolveExit(); failed(error.message); });
    child.once('exit', (code, signal) => { entry.exitSeen = true; resolveExit(); failed(`process exited (${signal || code})`); });
    const receive = stderr => {
      let pending = '', forwarded = 0;
      return chunk => {
        pending += chunk;
        // Child scripts keep complete structured logs themselves. Bound only
        // this launcher's parser/console copies, including unterminated output.
        if (pending.length > 65536) pending = pending.slice(-65536);
        let end;
        while ((end = pending.indexOf('\n')) !== -1) {
          const line = pending.slice(0, end).replace(/\r$/, ''); pending = pending.slice(end + 1);
          if (!stderr && entry.accept) {
            try { const result = entry.accept(line); if (result) { entry.accept = null; entry.resolve(result); } }
            catch (error) { entry.reject(error); }
          }
          if (stderr || /^(?:BROWSER_ERROR|SPUTNIK_ERROR|SPUTNIK_CONTROL|SPUTNIK_MONITOR|LIVE_RELOAD_REFUSED)/.test(line)) {
            entry.tail = `${entry.tail}\n${line}`.slice(-4096);
            if (forwarded++ < 16) output(`[${label}] ${line.slice(0, 1000)}`);
            else if (forwarded === 17) output(`[${label}] Further messages remain in the session logs.`);
          }
        }
      };
    };
    child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
    child.stdout.on('data', receive(false)); child.stderr.on('data', receive(true));
    entry.waitFor = accept => new Promise((resolve, reject) => {
      entry.accept = accept;
      const timeout = setTimeout(() => reject(Error(`${label}: startup did not complete within ${startupTimeoutMs / 1000}s`)), startupTimeoutMs);
      entry.resolve = value => { clearTimeout(timeout); resolve(value); };
      entry.reject = error => { clearTimeout(timeout); reject(error); };
    });
    return entry;
  }

  const start = async () => {
    const host = startChild('host', 'live-test.mjs', {
      KINGRT_LIVE_BROWSER: '1', KINGRT_LIVE_ROOM: env.KINGRT_LIVE_ROOM || 'sputnik-local',
    });
    let info, windowReady = false;
    await host.waitFor(line => {
      if (line.startsWith('KINGRT_LIVE_READY ')) {
        info = JSON.parse(line.slice('KINGRT_LIVE_READY '.length));
        if (typeof info.room !== 'string' || typeof info.local !== 'string' || !/^https?:\/\//.test(info.local) ||
            typeof info.directory !== 'string' || typeof info.controlPath !== 'string' || dirname(info.controlPath) !== info.directory) throw Error('Invalid host readiness metadata');
        host.controlPath = info.controlPath;
      }
      if (line === 'The real-device browser session is open and stays open. Join when ready.') windowReady = true;
      return info && windowReady ? info : null;
    });
    if (stopping) return;
    output(`Call window open: ${info.local}`);
    output('Click Join when ready. Only the Sputnik peers start generated media automatically.');
    const bots = startChild('sputnik', 'sputnik.mjs', { KINGRT_SPUTNIK_NAMES: NAMES.join(','), KINGRT_SPUTNIK_TONE: '1', KINGRT_SPUTNIK_URL: info.local });
    const joined = new Map();
    await bots.waitFor(line => {
      if (!line.startsWith('SPUTNIK_READY ')) return null;
      const peer = JSON.parse(line.slice('SPUTNIK_READY '.length));
      if (!NAMES.includes(peer.name) || peer.url !== info.local || typeof peer.controlPath !== 'string' || dirname(peer.controlPath) !== info.directory) throw Error('Invalid Sputnik readiness metadata');
      joined.set(peer.name, peer);
      bots.controlPath ||= peer.controlPath;
      return joined.size === NAMES.length ? true : null;
    });
    if (stopping) return;
    await publish({ ...info, launcherPid: process.pid, headPid: host.child.pid, sputnikPid: bots.child.pid,
      bots: NAMES.map(name => ({ name, pid: bots.child.pid, controlPath: joined.get(name).controlPath })),
      sharedSputnikBrowser: true, status: 'ready', startedAt: new Date().toISOString(),
      generatedAudio: 'Brief test tones; no microphone capture by Sputnik peers',
    });
    if (stopping) return;
    output(`Sputnik1 and Sputnik2 are ready in one headless browser. Logs: ${info.directory}`);
    output('Press Ctrl+C to stop the host and both Sputniks.');
    readySettled = true; resolveReady(metadata);
  };
  void start().catch(error => { rejectStartup(error); void stop(error.message, 1); });
  return { ready, closed, stop, killOwned };
}

async function main() {
  const call = createLocalCall();
  const interrupt = () => { void call.stop(); };
  process.once('SIGINT', interrupt); process.once('SIGTERM', interrupt);
  // Normal signals allow graceful browser shutdown; an unexpected parent exit
  // still signals only the child groups this launcher created.
  process.once('exit', call.killOwned);
  try { await call.ready; }
  catch (error) { console.error(`KingRT local session could not start: ${error.message}`); }
  const result = await call.closed;
  process.exitCode = result.exitCode;
  process.removeListener('SIGINT', interrupt); process.removeListener('SIGTERM', interrupt); process.removeListener('exit', call.killOwned);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
