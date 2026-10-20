import { MeshClient } from './mesh.js';
import { installAudit } from './audit.js';

const $ = id => document.getElementById(id);
const mesh = new MeshClient();
installAudit(mesh);
let stream = null, joined = false, joining = false, selfId, peers = [];
let microphone = true, camera = true, toastTimer;
let latestStats = {}, transportStats = null;
const tiles = new Map();
const MEDIA_GRACE_MS = 10000;
const MEDIA_STALE_MS = 5000;
const params = new URLSearchParams(location.search);
$('room').value = params.get('room')?.match(/^[a-zA-Z0-9_-]{1,80}$/)?.[0] || `room-${crypto.randomUUID().slice(0, 8)}`;
try { $('name').value = localStorage.getItem('kingrt-name') || ''; } catch { /* storage optional */ }
$('secure-notice').hidden = window.isSecureContext;

function toast(message) {
  $('toast').textContent = message; $('toast').hidden = false;
  clearTimeout(toastTimer); toastTimer = setTimeout(() => $('toast').hidden = true, 4500);
}

async function capture() {
  if (stream) return stream;
  microphone = $('microphone').checked; camera = $('camera').checked;
  if (!microphone && !camera) return new MediaStream();
  if (!navigator.mediaDevices?.getUserMedia) throw Error('Open the secure HTTPS address to use your camera and microphone.');
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: microphone ? { echoCancellation: true, noiseSuppression: true, autoGainControl: true } : false,
      video: camera ? { width: { ideal: 640 }, height: { ideal: 360 }, frameRate: { ideal: 15 } } : false });
  } catch (error) {
    if (error.name === 'NotFoundError' && camera && microphone) {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      camera = false; $('camera').checked = false; toast('No camera found. You can join with audio.');
    } else throw Error(error.name === 'NotAllowedError' ? 'Camera or microphone permission was declined. Allow access in your browser, or turn those devices off to listen.' : error.message);
  }
  $('preview').srcObject = stream;
  $('preview-placeholder').hidden = stream.getVideoTracks().length > 0;
  return stream;
}

$('preview-button').addEventListener('click', async () => {
  $('preview-button').disabled = true;
  try { await capture(); } catch (error) { $('join-error').textContent = error.message; }
  finally { $('preview-button').disabled = false; }
});

for (const id of ['microphone', 'camera']) $(id).addEventListener('change', () => {
  if (stream) { stream.getTracks().forEach(track => track.stop()); stream = null; $('preview').srcObject = null; $('preview-placeholder').hidden = false; }
});

$('join-form').addEventListener('submit', async event => {
  event.preventDefault(); if (joining || joined) return;
  joining = true; $('join').disabled = true; $('join-error').textContent = '';
  try {
    const local = await capture();
    // Set up audio while the join gesture is active, before signaling completes.
    await mesh.join({ url: `${location.protocol === 'https:' ? 'wss:' : 'ws:'}//${location.host}/signal`,
      room: $('room').value.trim(), name: $('name').value.trim(), stream: local });
    joined = true;
    microphone = $('microphone').checked; camera = $('camera').checked && local.getVideoTracks().length > 0;
    mesh.setMicrophone(microphone); mesh.setCamera(camera);
    $('local-video').srcObject = local;
    $('local-name').textContent = `${$('name').value.trim()} · You`;
    $('room-title').textContent = `# ${$('room').value.trim()}`;
    $('lobby').hidden = true; $('call').hidden = false;
    const url = new URL(location.href); url.searchParams.set('room', $('room').value.trim()); history.replaceState(null, '', url);
    try { localStorage.setItem('kingrt-name', $('name').value.trim()); } catch { /* storage optional */ }
    updateControls(); renderPeers();
  } catch (error) { $('join-error').textContent = error.message; }
  finally { joining = false; $('join').disabled = false; }
});

function updateControls() {
  $('toggle-mic').textContent = microphone ? 'Mic on' : 'Mic off';
  $('toggle-mic').setAttribute('aria-pressed', String(microphone));
  $('toggle-camera').textContent = camera ? 'Camera on' : 'Camera off';
  $('toggle-camera').setAttribute('aria-pressed', String(camera));
  $('local-video').hidden = !camera;
  $('local-flags').textContent = microphone ? '' : 'Mic off';
}
$('toggle-mic').addEventListener('click', () => {
  if (!microphone && !stream?.getAudioTracks().length) return toast('No microphone is connected. Leave and rejoin with a microphone to speak.');
  microphone = !microphone; mesh.setMicrophone(microphone); updateControls();
});
$('toggle-camera').addEventListener('click', () => {
  if (!stream?.getVideoTracks().length) return toast('No camera is connected. Leave and rejoin with a camera to enable video.');
  camera = !camera; mesh.setCamera(camera); updateControls();
});
$('leave').addEventListener('click', async () => {
  joined = false; await mesh.leave();
  stream?.getTracks().forEach(track => track.stop()); stream = null;
  $('preview').srcObject = null; $('local-video').srcObject = null; $('preview-placeholder').hidden = false;
  peers = []; renderPeers(); $('lobby').hidden = false; $('call').hidden = true;
  $('connection').textContent = 'Local mesh calls';
});
$('repair').addEventListener('click', () => { mesh.repair(); toast('Checking peer connections…'); });
$('resume-audio').addEventListener('click', async () => { await mesh.resumeAudio?.(); $('resume-audio').hidden = true; renderRoomStatus(); });
$('invite').addEventListener('click', async () => {
  try {
    const url = new URL(location.href);
    if (['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) {
      const config = await fetch('/api/config').then(r => r.json());
      if (config.lanAddresses?.length && config.httpsPort) { url.protocol = 'https:'; url.hostname = config.lanAddresses[0]; url.port = config.httpsPort; }
      else return toast('Open the host dashboard for a shareable local network link. Localhost links work only on this computer.');
    }
    await navigator.clipboard.writeText(url.toString()); toast('Room link copied.');
  } catch { toast(`Invite link: ${location.href}`); }
});

function renderPeers() {
  const remote = peers.filter(peer => peer.id !== selfId);
  const ids = new Set(remote.map(peer => peer.id));
  for (const [id, tile] of tiles) if (!ids.has(id)) { tile.element.remove(); tiles.delete(id); }
  for (const peer of remote) {
    let tile = tiles.get(peer.id);
    if (!tile) {
      const element = document.createElement('article'); element.className = 'tile'; element.dataset.peer = peer.id;
      const placeholder = document.createElement('div'); placeholder.className = 'tile-placeholder';
      const canvas = document.createElement('canvas'); canvas.hidden = true;
      const label = document.createElement('div'); label.className = 'tile-label';
      const name = document.createElement('span'), flags = document.createElement('span'); label.append(name, flags);
      const mute = document.createElement('button'); mute.className = 'peer-mute'; mute.type = 'button';
      mute.textContent = 'Mute'; mute.setAttribute('aria-pressed', 'false');
      mute.addEventListener('click', () => {
        tile.muted = !tile.muted; mesh.setPeerMuted(peer.id, tile.muted);
        mute.textContent = tile.muted ? 'Unmute' : 'Mute';
        mute.setAttribute('aria-pressed', String(tile.muted));
        mute.setAttribute('aria-label', `${tile.muted ? 'Unmute' : 'Mute'} ${tile.name.textContent} for me`);
        tile.flags.textContent = tile.muted ? 'Muted for you' : peers.find(value => value.id === peer.id)?.microphone === false ? 'Mic off' : '';
      });
      element.append(placeholder, canvas, label, mute); $('tiles').append(element);
      tile = { element, placeholder, canvas, name, flags, mute, muted: false, frames: 0, seenAt: Date.now() }; tiles.set(peer.id, tile);
    }
    tile.name.textContent = peer.name; tile.placeholder.textContent = peer.name;
    tile.flags.textContent = tile.muted ? 'Muted for you' : peer.microphone === false ? 'Mic off' : '';
    tile.mute.setAttribute('aria-label', `${tile.muted ? 'Unmute' : 'Mute'} ${peer.name} for me`);
    if (peer.camera === false) tile.canvas.hidden = true;
  }
  $('tiles').classList.toggle('many', remote.length >= 3);
  renderRoomStatus();
}

function renderRoomStatus() {
  const remote = peers.filter(peer => peer.id !== selfId);
  const count = `${remote.length + 1} people in the room`;
  let message = remote.length ? count : 'The room is yours. Invite someone to join.';
  if (mesh.state === 'reconnecting') message = `${remote.length ? count + ' · ' : ''}Reconnecting to the host…`;
  else if (remote.length) {
    const now = Date.now(), media = mesh.media;
    const audioPaused = media?.audioContext?.state === 'suspended';
    const missing = [];
    let connecting = false, wantsSound = false;
    let channelOpen = false;
    for (const link of mesh.links.values()) if (link.channel?.readyState === 'open') { channelOpen = true; break; }
    for (const peer of remote) {
      const tile = tiles.get(peer.id); if (!tile) continue;
      const audio = media?.audioPeers.get(peer.id), video = media?.videoPeers.get(peer.id);
      const soundExpected = peer.microphone === true && !mesh.isPeerMuted(peer.id);
      wantsSound ||= soundExpected;
      const audioExpected = soundExpected && !audioPaused, videoExpected = peer.camera === true;
      if (audioExpected && !tile.audioExpected) tile.audioExpectedAt = now;
      if (videoExpected && !tile.videoExpected) tile.videoExpectedAt = now;
      tile.audioExpected = audioExpected; tile.videoExpected = videoExpected;
      const audioFresh = audio?.completed > 0 && now - (audio.lastCompletedAt || 0) < MEDIA_STALE_MS;
      const videoFresh = video?.decoded > 0 && now - (mesh.renderTimes.get(peer.id) || 0) < MEDIA_STALE_MS;
      const audioMissing = audioExpected && !audioFresh;
      const videoMissing = videoExpected && !videoFresh;
      const waitingAudio = audioMissing && now - tile.audioExpectedAt >= MEDIA_GRACE_MS;
      const waitingVideo = videoMissing && now - tile.videoExpectedAt >= MEDIA_GRACE_MS;
      const unknown = typeof peer.microphone !== 'boolean' || typeof peer.camera !== 'boolean';
      if (!channelOpen && (audioExpected || videoExpected || unknown)) connecting = true;
      const waitingConnection = unknown && !audio?.received && !video?.decoded && now - tile.seenAt >= MEDIA_GRACE_MS;
      if (waitingAudio || waitingVideo || waitingConnection) missing.push({ name: peer.name, audio: waitingAudio, video: waitingVideo, connection: waitingConnection });
      else if (audioMissing || videoMissing || unknown && !channelOpen) connecting = true;
    }
    if (missing.length === 1) {
      const peer = missing[0];
      const medium = peer.audio && peer.video ? 'audio and video' : peer.audio ? 'audio' : peer.video ? 'video' : null;
      message += medium ? ` · Waiting for ${medium} from ${peer.name}` : ` · Waiting for ${peer.name} to connect`;
    } else if (missing.length > 1) {
      const names = missing.slice(0, 2).map(peer => peer.name).join(' and ');
      message += ` · Waiting for ${names}${missing.length > 2 ? ` and ${missing.length - 2} more` : ''}`;
    } else if (connecting) message += ' · Connecting media…';
    if (audioPaused && wantsSound) message += ' · Enable sound to hear audio';
  }
  if ($('room-status').textContent !== message) $('room-status').textContent = message;
}

mesh.addEventListener('state', ({ detail }) => {
  if (detail.id) selfId = detail.id;
  $('connection').textContent = { connected: 'Connected to room', connecting: 'Connecting…', reconnecting: 'Reconnecting…', disconnected: 'Disconnected', joined: 'In your room' }[detail.state] || detail.state;
  renderRoomStatus();
});
mesh.addEventListener('peers', ({ detail }) => { peers = detail; renderPeers(); });
mesh.addEventListener('frame', ({ detail: { peerId, frame } }) => {
  try {
    const tile = tiles.get(peerId); if (!tile || peers.find(peer => peer.id === peerId)?.camera === false) return;
    tile.canvas.width = frame.displayWidth || frame.width; tile.canvas.height = frame.displayHeight || frame.height;
    tile.canvas.getContext('2d').drawImage(frame, 0, 0); tile.canvas.hidden = false; tile.frames++;
    mesh.markRendered?.(peerId);
    tile.canvas.dataset.frames = String(tile.frames);
  } finally { frame.close(); }
});
mesh.addEventListener('stats', ({ detail }) => {
  latestStats = detail; renderStats();
  if (detail.audioSuspended) $('resume-audio').hidden = false;
  renderRoomStatus();
});
function renderStats() {
  const detail = latestStats;
  const links = transportStats?.links || [];
  const rtt = links.map(link => link.rttMs).filter(Number.isFinite);
  const rate = key => {
    const values = links.map(link => link[key]).filter(Number.isFinite);
    if (!values.length) return null;
    const value = values.reduce((sum, entry) => sum + entry, 0);
    return value >= 1_000_000 ? `${(value / 1_000_000).toFixed(1)} Mbps` : `${Math.round(value / 1000)} kbps`;
  };
  const up = rate('sendBitsPerSecond'), down = rate('receiveBitsPerSecond');
  $('stats').textContent = `${detail.channels ?? 0}/${detail.neighbors ?? 0} neighbor links · ${detail.receivedVideo ?? 0} video frames · ${detail.receivedAudio ?? 0} audio blocks · ${detail.forwarded ?? 0} forwarded` +
    (rtt.length ? ` · ${(Math.max(...rtt)).toFixed(1)} ms RTT` : '') + (up && down ? ` · ↑ ${up} ↓ ${down}` : '');
}
const transportTimer = setInterval(async () => {
  if (!joined) { transportStats = null; return; }
  try { transportStats = await mesh.getTransportStats(); renderStats(); } catch { /* The next sample can recover after a link closes. */ }
}, 5000);
mesh.addEventListener('error', ({ detail }) => {
  if (joined) toast(detail.message); else $('join-error').textContent = detail.message;
});
window.addEventListener('pagehide', () => { clearInterval(transportTimer); mesh.leave(); stream?.getTracks().forEach(track => track.stop()); });
// Exposes runtime observations for the real-browser acceptance harness.
window.__kingrt = { mesh, get peers() { return peers; }, get joined() { return joined; }, get stream() { return stream; } };
