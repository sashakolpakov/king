import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { peerIceServers } from '../../shared/ice.js';

/** Launch the real PHP process; Node owns no room or signaling state here. */
export function createPhpHead({ phpBinary = process.env.KINGRT_PHP_BINARY || 'php', phpArgs = [], scriptPath = fileURLToPath(new URL('./head.php', import.meta.url)), host = '127.0.0.1', port = 0, audit, startupTimeoutMs = 8000, ...options } = {}) {
  if (host !== '127.0.0.1') throw new TypeError('The PHP control listener must bind to loopback behind the public TLS host');
  if (!Array.isArray(phpArgs) || phpArgs.length > 32 || phpArgs.some(value => typeof value !== 'string' || value.length > 2048 || value.includes('\0'))) throw new TypeError('phpArgs must contain at most 32 bounded command arguments');
  for (const [key, value, minimum, maximum] of [['port', port, 0, 65535], ['maxPeers', options.maxPeers ?? 10, 1, 10], ['maxRooms', options.maxRooms ?? 100, 1, 1000], ['maxConnections', options.maxConnections ?? 256, 1, 1200], ['heartbeatMs', options.heartbeatMs ?? 15000, 20, 2_147_483_647], ['repairCooldownMs', options.repairCooldownMs ?? 60000, 20, 2_147_483_647], ['sessionTtlSeconds', options.sessionTtlSeconds ?? 21600, 1, 86400], ['startupTimeoutMs', startupTimeoutMs, 100, 60000]]) {
    if (!Number.isSafeInteger(value) || value < minimum || value > maximum) throw new TypeError(`${key} must be an integer between ${minimum} and ${maximum}`);
  }
  peerIceServers(options.iceServers);
  let child;
  let bound;
  let starting;
  let sequence = Promise.resolve();
  let lastError;
  const stopping = new WeakSet();
  const enqueue = task => { const result = sequence.then(task); sequence = result.catch(() => {}); return result; };
  const safeAudit = record => { try { audit?.onEvent?.(record); } catch {} };

  async function launch() {
    if (child && bound) return { ...bound };
    const iceServers = peerIceServers(options.iceServers);
    lastError = undefined;
    const nativeArgs = options.socketRuntime === 'king' || options.requireKingExtension
      ? ['-d', 'king.tcp_connect_timeout_ms=20', '-d', 'king.websocket_default_max_payload_size=65536', '-d', 'king.websocket_default_max_queued_messages=64', '-d', 'king.websocket_default_max_queued_bytes=262144'] : [];
    const process = spawn(phpBinary, [...phpArgs, ...nativeArgs, scriptPath], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...globalThis.process.env, KINGRT_PHP_OPTIONS: JSON.stringify({ ...options, iceServers, host, port, audit: Boolean(audit) }) },
      windowsHide: true,
    });
    child = process;
    let stderr = '';
    let pending = '';
    process.stderr.setEncoding('utf8');
    process.stdout.setEncoding('utf8');
    process.stderr.on('data', data => { stderr = (stderr + data).slice(-4096); });
    const readiness = new Promise((resolve, reject) => {
      const timeout = setTimeout(() => { process.kill(); reject(new Error('PHP control-plane startup timed out')); }, startupTimeoutMs);
      timeout.unref();
      process.on('error', error => {
        clearTimeout(timeout); lastError = error;
        if (!process.pid && child === process) { child = undefined; bound = undefined; }
        reject(new Error(`Could not start PHP control plane: ${error.message}`));
      });
      process.on('exit', (code, signal) => {
        clearTimeout(timeout);
        if (child === process) { child = undefined; bound = undefined; }
        const error = new Error(`PHP control plane exited (${signal || code})${stderr ? `: ${stderr.trim()}` : ''}`);
        if (!stopping.has(process)) lastError = error;
        reject(error);
      });
      process.stdout.on('data', data => {
        pending += data;
        if (pending.length > 65536) { process.kill(); reject(new Error('PHP control-plane output exceeded its bound')); return; }
        while (pending.includes('\n')) {
          const end = pending.indexOf('\n');
          const line = pending.slice(0, end); pending = pending.slice(end + 1);
          let record;
          try { record = JSON.parse(line); } catch { continue; }
          if (record.event === 'ready' && record.host === host && Number.isInteger(record.port) && record.port > 0 && record.port <= 65535) {
            clearTimeout(timeout);
            if (record.websocketPort !== undefined && (!Number.isInteger(record.websocketPort) || record.websocketPort < 1 || record.websocketPort > 65535 || record.socketRuntime !== 'king')) {
              process.kill(); reject(new Error('Invalid PHP native listener address')); return;
            }
            bound = { host, port: record.port, ...(record.websocketPort ? { websocketPort: record.websocketPort, socketRuntime: record.socketRuntime } : {}) };
            resolve({ ...bound });
          } else if (record.event === 'audit' && record.record && typeof record.record === 'object') safeAudit(record.record);
        }
      });
    });
    try { return await readiness; }
    catch (error) {
      if (process.pid && process.exitCode === null && process.signalCode === null) await new Promise(resolve => {
        const timeout = setTimeout(() => { process.kill('SIGKILL'); resolve(); }, 2000);
        timeout.unref();
        process.once('exit', () => { clearTimeout(timeout); resolve(); });
        process.kill();
      });
      throw error;
    }
  }

  async function halt() {
    const process = child;
    if (!process) { bound = undefined; return; }
    stopping.add(process);
    await new Promise(resolve => {
      if (!process.pid || process.exitCode !== null || process.signalCode !== null) { resolve(); return; }
      const timeout = setTimeout(() => process.kill('SIGKILL'), 2000);
      timeout.unref();
      process.once('exit', () => { clearTimeout(timeout); resolve(); });
      process.kill('SIGTERM');
    });
    if (child === process) { child = undefined; bound = undefined; }
  }

  return {
    start() {
      if (starting) return starting;
      const pending = enqueue(launch);
      starting = pending;
      const clear = () => { if (starting === pending) starting = undefined; };
      pending.then(clear, clear);
      return pending;
    },
    stop() { starting = undefined; return enqueue(halt); },
    address: () => bound ? { ...bound } : null,
    get lastError() { return lastError; },
    get pid() { return child?.pid; },
  };
}
