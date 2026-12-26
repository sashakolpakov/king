import { createHost } from './host.mjs';
import runtime from '../desktop/runtime.cjs';

function port(name, fallback) {
  const value = Number(process.env[name] ?? fallback);
  if (!Number.isInteger(value) || value < 0 || value > 65535) throw Error(`${name} must be a port number.`);
  return value;
}

try {
  const phpRuntime = runtime.resolvePhpRuntime({ packaged: false });
  const head = await createHost({ port: port('KINGRT_PORT', 8080), httpsPort: port('KINGRT_HTTPS_PORT', 8443),
    host: process.env.KINGRT_HOST || '0.0.0.0', dataDir: process.env.KINGRT_DATA_DIR,
    certFile: process.env.KINGRT_TLS_CERT, keyFile: process.env.KINGRT_TLS_KEY,
    iceServers: JSON.parse(process.env.KINGRT_ICE_SERVERS || '[]'),
    stun: process.env.KINGRT_LOCAL_STUN !== '0', stunPort: port('KINGRT_STUN_PORT', 0),
    ...phpRuntime,
  });
  await head.start();
  console.log('KingRT is running.');
  if (head.loopback) console.log(`  This computer: http://${head.loopback}:${head.address().port}`);
  for (const address of head.lanAddresses) console.log(`  Local network: https://${address}:${head.address('https').port}`);
  if (head.stunAddress()) console.log(`  Local connectivity discovery: UDP ${head.stunAddress().port}`);
  console.log(phpRuntime.socketRuntime === 'king' ? '  Control sockets: original native King extension.' : '  Development adapter: PHP streams. Native King sockets are not in use.');
  if (head.lanAddresses.length) console.log('LAN devices: trust this host’s certificate first. See docs/network.md.');
  console.log('Press Ctrl+C to stop.');
  let stopping = false;
  const stop = async () => { if (stopping) return; stopping = true; await head.stop(); };
  process.once('SIGINT', stop); process.once('SIGTERM', stop);
} catch (error) {
  console.error(`KingRT could not start: ${error.message}`);
  process.exitCode = 1;
}
