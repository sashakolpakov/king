import { MeshClient, summarizeDescription } from './mesh.js';
import { peerIceServers } from '../shared/ice.js';

const $ = id => document.getElementById(id);
const mesh = new MeshClient();
const ua = navigator.userAgent.slice(0, 512);
const browser = /Edg\//.test(ua) ? 'Edge' : /Firefox\//.test(ua) ? 'Firefox' : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : 'Browser';
const browserMatch = ({ Edge: /Edg\/(\d+)/, Firefox: /Firefox\/(\d+)/, Chrome: /Chrome\/(\d+)/, Safari: /Version\/(\d+)/ })[browser]?.exec(ua);
const platform = /Windows/.test(ua) ? 'Windows' : /Android/.test(ua) ? 'Android' : /iPhone|iPad/.test(ua) ? 'iOS' : /Macintosh/.test(ua) ? 'macOS' : /Linux/.test(ua) ? 'Linux' : 'Unknown OS';
const name = `${browser}${browserMatch?.[1] || ''} ${platform} probe`.slice(0, 40);
const suppliedRoom = new URL(location.href).searchParams.get('room');
const roomNonce = () => [...crypto.getRandomValues(new Uint8Array(6))].map(value => value.toString(16).padStart(2, '0')).join('');
$('room').value = /^[a-zA-Z0-9_-]{1,80}$/.test(suppliedRoom || '') ? suppliedRoom : `route-${roomNonce()}`;
$('browser-name').textContent = name;
$('secure-context').textContent = window.isSecureContext ? 'Yes' : 'No — camera and microphone comparison requires the host’s HTTPS address.';

let active, report = null, timer, updating = false;
const safeNumber = value => Number.isFinite(value) && value >= 0 ? value : null;
const environment = {
  userAgent: ua, browser, majorVersion: browserMatch ? Number(browserMatch[1]) : null, platform,
  secureContext: window.isSecureContext, scheme: location.protocol,
  features: { peerConnection: typeof RTCPeerConnection === 'function', audioContext: typeof AudioContext === 'function',
    canvasCapture: typeof HTMLCanvasElement.prototype.captureStream === 'function', getUserMedia: Boolean(navigator.mediaDevices?.getUserMedia),
    audioWorklet: typeof AudioWorkletNode === 'function', webAssembly: typeof WebAssembly === 'object',
    worker: typeof Worker === 'function', subtleCrypto: Boolean(crypto.subtle) },
};

// Keep reports independent of any future free-form error messages in the core.
function sanitized(value, key = '') {
  if (['sdp', 'candidate', 'address', 'ip', 'url', 'deviceId', 'label', 'message'].includes(key)) return undefined;
  if (Array.isArray(value)) return value.slice(0, 256).map(item => sanitized(item));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([name, item]) => [name, sanitized(item, name)]).filter(([, item]) => item !== undefined));
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string') return value.slice(0, key === 'userAgent' ? 512 : 240);
  return value;
}

function localGatherCheck(signal, iceServers) {
  return new Promise(resolve => {
    const pc = new RTCPeerConnection({ iceServers: peerIceServers(iceServers), bundlePolicy: 'max-bundle' });
    const result = { state: 'starting', generated: 0, gatheringEnded: false, timedOut: false, kinds: {}, families: {}, transports: {}, errors: [], description: null };
    let finished = false, timeout;
    const finish = (state, error) => {
      if (finished) return;
      finished = true; clearTimeout(timeout); signal.removeEventListener('abort', cancel);
      result.state = state; result.description = summarizeDescription(pc.localDescription);
      if (error) result.errors.push({ name: error.name || 'Error' });
      pc.onicecandidate = null; pc.onicecandidateerror = null; pc.onicegatheringstatechange = null;
      pc.close(); resolve(result);
    };
    const cancel = () => finish('canceled');
    signal.addEventListener('abort', cancel, { once: true });
    pc.onicecandidate = ({ candidate }) => {
      if (!candidate) { result.gatheringEnded = true; finish('complete'); return; }
      result.generated++;
      const fields = candidate.candidate.split(/\s+/), address = candidate.address || fields[4] || '';
      const kind = ['host', 'srflx', 'prflx', 'relay'].includes(candidate.type) ? candidate.type : 'unknown';
      const family = address.endsWith('.local') ? 'mdns' : address.includes(':') ? 'ipv6' : /^\d+\.\d+\.\d+\.\d+$/.test(address) ? 'ipv4' : 'other';
      const protocol = String(candidate.protocol || fields[2] || '').toLowerCase();
      const transport = ['udp', 'tcp'].includes(protocol) ? protocol : 'other';
      for (const [group, item] of [['kinds', kind], ['families', family], ['transports', transport]]) result[group][item] = (result[group][item] || 0) + 1;
    };
    pc.onicecandidateerror = event => { if (result.errors.length < 8) result.errors.push({ code: safeNumber(event.errorCode) }); };
    pc.onicegatheringstatechange = () => {
      result.state = pc.iceGatheringState;
      if (pc.iceGatheringState === 'complete') { result.gatheringEnded = true; finish('complete'); }
    };
    pc.createDataChannel('kingrt-local-route-check', { ordered: false, maxRetransmits: 0 });
    timeout = setTimeout(() => { result.timedOut = true; finish('timed-out'); }, 6000);
    pc.createOffer().then(offer => { if (!finished) return pc.setLocalDescription(offer); }).catch(error => finish('error', error));
    if (signal.aborted) cancel();
  });
}

async function createInput(compare) {
  if (compare) {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: true });
    return { stream, stop: async () => stream.getTracks().forEach(track => track.stop()) };
  }
  const canvas = document.createElement('canvas'); canvas.width = 320; canvas.height = 180;
  const context = canvas.getContext('2d'); let frame = 0;
  const draw = () => {
    context.fillStyle = '#242333'; context.fillRect(0, 0, 320, 180);
    context.fillStyle = '#c0acff'; context.fillRect((frame * 4) % 260, 135, 60, 20);
    context.fillStyle = '#eeedf3'; context.font = '20px sans-serif'; context.fillText('KingRT connection test', 12, 65); context.fillText(`Frame ${frame++}`, 12, 100);
  };
  draw(); const animation = setInterval(draw, 125);
  const audio = new AudioContext();
  try {
    await audio.resume();
    const oscillator = audio.createOscillator(), gain = audio.createGain(), destination = audio.createMediaStreamDestination();
    gain.gain.value = 0; oscillator.connect(gain).connect(destination); oscillator.start();
    const stream = new MediaStream([...canvas.captureStream(8).getVideoTracks(), ...destination.stream.getAudioTracks()]);
    return { stream, stop: async () => { clearInterval(animation); stream.getTracks().forEach(track => track.stop()); oscillator.stop(); oscillator.disconnect(); gain.disconnect(); await audio.close(); } };
  } catch (error) { clearInterval(animation); await audio.close(); throw error; }
}

function conclusion(value, finished = false) {
  const gather = value?.localGather, diagnostics = value?.diagnostics;
  if (gather?.gatheringEnded && gather.generated === 0) return 'Local ICE gathering completed with zero candidates. This browser produced no connection candidates. The report preserves its gathering and browser states for diagnosis.';
  const rejected = diagnostics?.links?.some(link => link.remoteDescription?.rejectedApplications > 0);
  if (rejected) return 'The peer rejected the data channel in its session description. The report contains the application-section counts.';
  if (diagnostics?.stats?.channels > 0 && diagnostics.stats.decodedAudio > 0 && diagnostics.stats.decodedVideo > 0) return 'Connection passed: the peer channel opened and this browser decoded both audio and video.';
  if (diagnostics?.peers?.length && diagnostics.stats.channels > 0) return 'The peer channel is open. Checking audio and video delivery…';
  if (diagnostics?.peers?.length) return finished ? 'A peer joined, but media delivery was not verified. Inspect the candidate and connection states in the report.' : 'The peer joined. Checking the data channel and media delivery…';
  if (gather?.generated > 0) return finished ? 'Local candidate gathering passed. No peer joined, so end-to-end delivery has not been verified.' : 'Local candidate gathering passed. Waiting for the automated peer in this room…';
  return finished ? 'The test stopped before a connection result was verified.' : 'Checking local candidate gathering and joining the test room…';
}

async function snapshot(run) {
  const diagnostics = sanitized(mesh.diagnostics());
  const transport = sanitized(await mesh.getTransportStats());
  return { revision: 1, startedAt: run.startedAt, sampledAt: new Date().toISOString(), room: run.room, name, input: run.compare ? 'camera-and-microphone' : 'synthetic-silent',
    environment, localGather: run.gather || { state: 'pending' }, diagnostics, transport, errors: run.errors.slice(-20), observations: run.observations.slice(-15) };
}

function render(value, finished = false) {
  report = value;
  $('report').textContent = JSON.stringify(value, null, 2);
  $('status').textContent = conclusion(value, finished);
  $('local-result').textContent = value.localGather.gatheringEnded ? `${value.localGather.generated} candidates; gathering complete` : value.localGather.state;
  const stats = value.diagnostics?.stats || {};
  $('delivery-result').textContent = `${stats.channels || 0} open peer channels · ${stats.decodedAudio || 0} decoded audio blocks · ${stats.decodedVideo || 0} decoded video frames`;
  $('copy-report').disabled = false; $('download-report').disabled = false;
}

async function update() {
  const run = active;
  if (!run || run.closed || updating) return;
  updating = true;
  try {
    const value = await snapshot(run);
    if (active !== run || run.closed) return;
    run.observations.push({ at: value.sampledAt, localGather: run.gather?.state || 'pending', generated: run.gather?.generated ?? null,
      channels: value.diagnostics.stats.channels, decodedAudio: value.diagnostics.stats.decodedAudio, decodedVideo: value.diagnostics.stats.decodedVideo,
      links: value.diagnostics.links.map(link => ({ peerId: link.peerId, connection: link.connectionState, ice: link.iceConnectionState, candidates: link.candidates, local: link.localDescription, remote: link.remoteDescription })) });
    if (run.observations.length > 15) run.observations.shift();
    render(value);
  } catch (error) { run.errors.push({ name: error.name || 'Error', stage: 'report' }); }
  finally { updating = false; }
}

async function stop(reason = 'stopped') {
  const run = active;
  if (!run || run.closed) return;
  run.closed = true; clearInterval(timer); clearTimeout(run.deadline); run.abort.abort();
  try {
    await run.gathering?.catch(() => {});
    const value = await snapshot(run);
    value.finishedAt = new Date().toISOString(); value.finishReason = reason;
    render(value, true);
    console.info('KINGRT_CONNECTION_TEST_REPORT', value);
  } finally {
    await Promise.allSettled([mesh.leave(), run.input?.stop()]);
    if (active === run) active = null;
    $('start-test').disabled = false; $('room').disabled = false; $('compare-devices').disabled = false; $('stop-test').disabled = true;
  }
}

async function start() {
  if (active) return;
  const room = $('room').value.trim();
  if (!/^[a-zA-Z0-9_-]{1,80}$/.test(room)) { $('test-error').textContent = 'Use 1–80 letters, numbers, hyphens or underscores for the room.'; return; }
  const run = { room, compare: $('compare-devices').checked, startedAt: new Date().toISOString(), abort: new AbortController(), errors: [], observations: [] };
  active = run; $('test-error').textContent = ''; $('start-test').disabled = true; $('room').disabled = true; $('compare-devices').disabled = true; $('stop-test').disabled = false;
  $('status').textContent = 'Starting the connection test…';
  run.deadline = setTimeout(() => stop('time-limit'), 30_000);
  try {
    if (!environment.features.peerConnection || !environment.features.audioContext || !environment.features.canvasCapture) throw new Error('This browser does not expose the peer connection, audio, or canvas capture features needed for this test.');
    if (run.compare && !environment.features.getUserMedia) throw new Error('Camera and microphone comparison requires the host’s HTTPS address.');
    run.input = await createInput(run.compare);
    if (active !== run || run.closed) { await run.input.stop(); return; }
    let iceServers = [];
    try { const config = await fetch('/api/config').then(response => response.json()); if (Array.isArray(config.iceServers)) iceServers = config.iceServers; } catch {}
    if (active !== run || run.closed) return;
    run.gathering = localGatherCheck(run.abort.signal, iceServers).then(result => { run.gather = result; return result; }, error => {
      run.gather = { state: 'error', generated: 0, gatheringEnded: false, errors: [{ name: error.name || 'Error' }] }; return run.gather;
    });
    timer = setInterval(update, 1000);
    await mesh.join({ url: location.href, room, name, stream: run.input.stream });
    if (active === run && !run.closed) await update();
  } catch (error) {
    if (run.closed) return;
    run.errors.push({ name: error.name || 'Error', stage: 'start' });
    $('test-error').textContent = error.name === 'NotAllowedError' ? 'Device access was declined. Clear the comparison checkbox to run the synthetic test.' : error.message;
    await stop('error');
  }
}

mesh.addEventListener('frame', ({ detail }) => { mesh.markRendered(detail.peerId); detail.frame.close(); });
mesh.addEventListener('error', ({ detail }) => { if (active && !active.closed) active.errors.push({ name: 'MeshError', stage: 'peer' }); });
$('test-form').addEventListener('submit', event => { event.preventDefault(); start(); });
$('stop-test').addEventListener('click', () => stop('manual'));
$('copy-link').addEventListener('click', async () => {
  const url = new URL(location.href); url.search = ''; url.searchParams.set('room', $('room').value.trim());
  try { await navigator.clipboard.writeText(url.href); $('status').textContent = 'Test link copied.'; } catch { $('test-error').textContent = 'Copy the test room from the room field and use the same room on the automated peer.'; }
});
$('copy-report').addEventListener('click', async () => {
  if (!report) return;
  try { await navigator.clipboard.writeText(JSON.stringify(report, null, 2)); $('status').textContent = 'Diagnostic report copied.'; } catch { $('test-error').textContent = 'Clipboard access is unavailable. Use Download report.'; }
});
$('download-report').addEventListener('click', () => {
  if (!report) return;
  const url = URL.createObjectURL(new Blob([JSON.stringify(report, null, 2)], { type: 'application/json' }));
  const link = document.createElement('a'); link.href = url; link.download = `kingrt-connection-${Date.now()}.json`; link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
});
window.addEventListener('pagehide', () => { if (active) { active.abort.abort(); clearInterval(timer); clearTimeout(active.deadline); mesh.leave(); active.input?.stop(); } });
window.__connectionTest = { mesh, start, stop, getReport: () => report };
