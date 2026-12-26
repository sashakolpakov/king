import { KIND } from './media-kinds.js';
import { createDevicePicker } from './device-picker.js';
import { MeshClient } from './mesh.js';
import { captureConstraints } from './media.js';
import { newRoom, readRoom, roomName, roomLinks, isLoopback } from './rooms.js';

const $ = id => document.getElementById(id);
const mesh = new MeshClient();
const tiles = new Map();
const MEDIA_GRACE_MS = 10000;
const MEDIA_STALE_MS = 5000;
let stream = null, joined = false, selfId, peers = [];
let pending = null, toastTimer, startedAt;
const devices = [$('microphone'), $('camera')];
const params = new URLSearchParams(location.search);
const invited = params.has('room');

function updateSetupLink() {
  const room = roomName($('room').value.trim());
  $('setup-link').href = room ? '/setup.html?room=' + room : '/setup.html';
}
function setRoom(room) {
  $('room').value = room;
  $('join-error').textContent = '';
  updateSetupLink();
}
$('new-room').onclick = () => {
  setRoom(newRoom());
  $('room').select();
};
$('room').oninput = () => {
  $('join-error').textContent = '';
  updateSetupLink();
};
$('room').addEventListener('paste', event => {
  const text = event.clipboardData?.getData('text/plain')?.trim();
  if (!text) return;
  event.preventDefault();
  try { setRoom(readRoom(text, location.origin)); }
  catch (error) {
    setRoom(text.slice(0, 2048));
    $('join-error').textContent = error.message;
  }
});
if (!invited) setRoom(newRoom());
else {
  try { setRoom(readRoom(location.href, location.origin)); }
  catch (error) { $('join-error').textContent = error.message; }
}
try { $('name').value = localStorage.getItem('kingrt-name') || ''; } catch { /* Optional. */ }
$('secure-notice').hidden = window.isSecureContext;

function toast(message) {
  $('toast').textContent = message;
  $('toast').hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => $('toast').hidden = true, 4500);
}

const picker = createDevicePicker({
  $, activeMedia: () => joined ? mesh.media : null, notify: toast,
  async switchSource(kind, id) {
    if (!joined) {
      // A preview belongs to the previously selected devices. Never open a new
      // camera or microphone just because a lobby setting changed.
      if (stream) releaseDevices();
      $('join-error').textContent = '';
      return;
    }
    const local = await mesh.enableDevice(kind, id);
    if (joined && stream === local && kind === 'video') $('local-video').srcObject = local;
  },
});

let meterContext, meterFrame;
function stopMeter() {
  cancelAnimationFrame(meterFrame);
  meterContext?.close().catch(() => {});
  meterContext = null;
  $('mic-check').hidden = true;
}
function startMeter(local) {
  if (!local.getAudioTracks().length || meterContext || !window.AudioContext) return;
  try {
    meterContext = new AudioContext();
    const analyser = meterContext.createAnalyser();
    meterContext.createMediaStreamSource(local).connect(analyser);
    const samples = new Float32Array(analyser.fftSize);
    $('mic-check').hidden = false;
    function measure() {
      analyser.getFloatTimeDomainData(samples);
      let energy = 0;
      for (const value of samples) energy += value * value;
      $('level').value = Math.min(1, Math.sqrt(energy / samples.length) * 6);
      meterFrame = requestAnimationFrame(measure);
    }
    measure();
  } catch { stopMeter(); }
}

function lockLobby(busy, progress = '') {
  const disabled = busy || !window.isSecureContext;
  for (const field of [...$('join-form').elements, ...devices, $('preview-button'), $('lobby-devices')]) field.disabled = disabled;
  $('cancel').hidden = !busy;
  $('cancel').disabled = false;
  $('listen').hidden = busy;
  $('join-progress').textContent = progress;
}
lockLobby(false);

function clearPreview() {
  stopMeter();
  $('preview').srcObject = null;
  $('preview').hidden = true;
  $('preview').parentElement.classList.remove('active');
  $('preview-label').textContent = 'Preview off';
  $('preview-action').textContent = 'Check devices';
}
function releaseDevices() {
  clearPreview();
  stream?.getTracks().forEach(track => track.stop());
  stream = null;
}
function showPreview() {
  const video = stream.getVideoTracks().length > 0;
  $('preview').srcObject = video ? stream : null;
  $('preview').hidden = !video;
  $('preview').parentElement.classList.add('active');
  $('preview-label').textContent = video ? 'Preview only' : 'Mic check';
  $('preview-action').textContent = 'Stop preview';
  startMeter(stream);
  for (const track of stream.getTracks()) {
    track.addEventListener('ended', () => {
      if (joined || pending || !stream?.getTracks().includes(track)) return;
      releaseDevices();
      $('join-error').textContent = 'A device was disconnected. Check your devices again.';
    }, { once: true });
  }
}
for (const device of devices) device.onchange = () => {
  releaseDevices();
  $('join-error').textContent = '';
};

async function capture(request) {
  if (stream?.getTracks().some(track => track.readyState === 'ended')) releaseDevices();
  if (stream) return stream;
  const [mic, camera] = devices.map(input => input.checked);
  if (!mic && !camera) return new MediaStream();
  if (!navigator.mediaDevices?.getUserMedia) throw Error('Device access is unavailable. You can still join as a listener.');
  try {
    return await navigator.mediaDevices.getUserMedia(captureConstraints(mic, camera, picker.selected));
  } catch (error) {
    if (request !== pending) throw error;
    if (error.name === 'OverconstrainedError') throw Error('A selected device is unavailable. Open device settings and choose a different input.');
    if (error.name === 'NotFoundError' && mic && camera && !picker.selected.video) {
      const local = await navigator.mediaDevices.getUserMedia(captureConstraints(true, false, picker.selected));
      if (request === pending) {
        $('camera').checked = false;
        toast('Camera unavailable. Using your microphone only.');
      }
      return local;
    }
    if (error.name === 'NotAllowedError') throw Error('Device access was declined. Allow it in your browser or join as a listener.');
    if (error.name === 'NotFoundError') throw Error('Device not found. Turn it off below the preview or join as a listener.');
    if (error.name === 'NotReadableError') throw Error('Could not start a device. Close other apps using it or join as a listener.');
    throw error;
  }
}

// Permission prompts may resolve after cancellation or a second join attempt.
async function start(previewOnly) {
  if (pending || joined) return;
  const name = $('name').value.trim();
  let room;
  if (!previewOnly) {
    if (!name) { $('join-error').textContent = 'Enter your name to join.'; $('name').focus(); return; }
    try { room = readRoom($('room').value, location.origin); }
    catch (error) { $('join-error').textContent = error.message; $('room').focus(); return; }
    setRoom(room);
  }
  const request = pending = {};
  $('join-error').textContent = '';
  lockLobby(true, stream || !devices.some(input => input.checked) ? 'Joining room…' : 'Waiting for device access…');
  try {
    const local = await capture(request);
    if (pending !== request) { local.getTracks().forEach(track => track.stop()); return; }
    stream = local;
    if (previewOnly) {
      if (!local.getTracks().length) throw Error('Choose a device below the preview first.');
      showPreview();
      return;
    }
    stopMeter();
    $('join-progress').textContent = 'Joining room…';
    await mesh.join({ url: location.href, room, name, stream: local });
    if (pending !== request) return;
    joined = true;
    startedAt = Date.now();
    clearPreview();
    $('local-video').srcObject = stream;
    $('local-name').textContent = name + ' · You';
    $('local-avatar').textContent = initials(name);
    $('room-title').textContent = room;
    $('room-title').title = room;
    $('duration').textContent = '00:00';
    document.title = room + ' · KingRT';
    showCall(true);
    $('room-title').focus();
    const url = new URL(location.href);
    url.searchParams.set('room', room);
    try { history.replaceState(null, '', url); } catch { /* Embedded browsers can disallow this. */ }
    try { localStorage.setItem('kingrt-name', name); } catch { /* Optional. */ }
    updateControls();
    renderPeers();
  } catch (error) {
    if (pending !== request) return;
    releaseDevices();
    if (joined) { await leave(error.message); return; }
    $('join-error').textContent = error.name === 'AbortError' ? 'Connection timed out. Check the host and retry.'
      : error.name === 'NotSupportedError' ? error.message + ' Try a current Chrome browser.'
      : error.message;
  } finally {
    if (pending === request) { pending = null; lockLobby(false); }
  }
}

$('preview-button').onclick = () => stream ? releaseDevices() : start(true);
$('join-form').onsubmit = event => { event.preventDefault(); start(false); };
$('listen').onclick = () => {
  if (!$('join-form').reportValidity()) return;
  releaseDevices();
  for (const device of devices) device.checked = false;
  $('join-form').requestSubmit();
};
$('cancel').onclick = async () => {
  pending = null;
  $('cancel').disabled = true;
  releaseDevices();
  await mesh.leave();
  lockLobby(false);
  $('join-error').textContent = '';
};

function showCall(active) {
  for (const id of ['help', 'lobby', 'footer']) $(id).hidden = active;
  $('live').hidden = $('call').hidden = !active;
}
function updateControls() {
  const { microphone, camera } = mesh.media;
  $('mic-label').textContent = microphone ? 'Mic on' : 'Mic off';
  $('toggle-mic').setAttribute('aria-pressed', String(microphone));
  $('camera-label').textContent = camera ? 'Camera on' : 'Camera off';
  $('toggle-camera').setAttribute('aria-pressed', String(camera));
  $('local-video').hidden = !camera;
  $('local-flags').textContent = microphone ? '' : 'Mic off';
}
async function toggleDevice(button, kind) {
  if (!joined || button.disabled) return;
  const session = mesh.session;
  button.disabled = true;
  $('call-devices').disabled = true;
  try {
    if (kind === 'audio' && mesh.media.microphone) mesh.setMicrophone(false);
    else if (kind === 'video' && mesh.media.camera) mesh.setCamera(false);
    else {
      const local = await mesh.enableDevice(kind, picker.forEnable(kind));
      if (session !== mesh.session || !joined) return;
      picker.enabled(kind);
      if (kind === 'video') $('local-video').srcObject = local;
    }
    updateControls();
  } catch (error) {
    if (joined && session === mesh.session && error.name !== 'AbortError') toast(error.message);
  } finally {
    if (session === mesh.session) {
      button.disabled = false;
      $('call-devices').disabled = $('toggle-mic').disabled || $('toggle-camera').disabled;
    }
  }
}
$('toggle-mic').onclick = event => toggleDevice(event.currentTarget, 'audio');
$('toggle-camera').onclick = event => toggleDevice(event.currentTarget, 'video');
mesh.addEventListener('device-ended', ({ detail }) => {
  if (!joined) return;
  updateControls();
  toast((detail.kind === 'audio' ? 'Microphone' : 'Camera') + ' disconnected. Turn it on again to reconnect.');
});
$('resume-audio').onclick = async () => {
  await mesh.resumeAudio();
  $('resume-audio').hidden = mesh.media?.audioContext?.state !== 'suspended';
  renderRoomStatus();
};

async function leave(reason = '') {
  if (!joined) return;
  joined = false;
  $('leave').disabled = true;
  picker.reset();
  const cleanup = mesh.leave();
  releaseDevices();
  $('local-video').srcObject = null;
  $('invite-dialog').close();
  $('mesh-dialog').close();
  $('invite-url').value = '';
  $('address').replaceChildren();
  $('toast').hidden = $('resume-audio').hidden = true;
  setChat(false);
  $('messages').replaceChildren();
  $('message').value = $('chat-status').textContent = '';
  $('send').disabled = false;
  try { await cleanup; }
  finally {
    peers = []; selfId = null; renderPeers();
    showCall(false);
    $('leave').disabled = $('call-devices').disabled = $('toggle-mic').disabled = $('toggle-camera').disabled = false;
    document.title = 'KingRT · Join a room';
    $('join-error').textContent = reason;
    $('join').focus();
  }
}
$('leave').onclick = () => leave();
window.addEventListener('pagehide', () => {
  pending = null;
  if (joined) leave();
  else { picker.reset(); releaseDevices(); mesh.leave(); lockLobby(false); }
});

function showAddress() {
  const url = new URL($('address').value);
  $('invite-url').value = url.href;
  $('copy-status').textContent = '';
  $('invite-hint').textContent = isLoopback(url.hostname)
    ? 'This link works only in another browser or tab on this computer.'
    : $('address').options.length > 1
      ? 'Choose your Wi-Fi or Ethernet address. Guests need to reach this network and trust the host certificate.'
      : 'Share this link only with people you want in the room. Anyone with the link can join.';
}
$('address').onchange = showAddress;
$('invite').onclick = async () => {
  const session = mesh.session;
  let config;
  if (isLoopback(location.hostname)) {
    try { config = await fetch('/api/config', { signal: AbortSignal.timeout(3000) }).then(response => response.json()); }
    catch { /* The same-computer URL remains usable. */ }
  }
  if (!joined || mesh.session !== session || $('invite-dialog').open) return;
  const links = roomLinks(location, mesh.room, config);
  $('address').replaceChildren(...links.map(link => new Option(link.label, link.url.href)));
  $('address').hidden = $('address-label').hidden = links.length < 2;
  $('invite-setup').href = $('setup-link').href;
  showAddress();
  $('invite-dialog').showModal();
};
$('invite-url').onclick = () => $('invite-url').select();
$('copy-link').onclick = async () => {
  const url = $('invite-url').value;
  try {
    await navigator.clipboard.writeText(url);
    if ($('invite-url').value === url) $('copy-status').textContent = 'Room link copied.';
  } catch {
    if ($('invite-url').value !== url) return;
    $('invite-url').select();
    $('copy-status').textContent = 'The link is selected. Use your device’s Copy command.';
  }
};

function initials(name) {
  return name.trim().split(/\s+/).slice(0, 2).map(part => Array.from(part)[0]).join('').toUpperCase();
}
let pinnedId = null;
function pinPeer(id) {
  pinnedId = id;
  $('tiles').classList.toggle('focused', Boolean(id));
  $('tiles').scrollTop = 0;
  for (const [peerId, tile] of tiles) {
    const pinned = peerId === id;
    tile.element.classList.toggle('pinned', pinned);
    tile.pin.setAttribute('aria-pressed', String(pinned));
    tile.pin.title = pinned ? 'Return to grid' : 'Pin participant';
  }
}

// Use levels already computed by the decoder. No extra audio graph or network
// messages are needed, and muted or stale channels must not stay highlighted.
let activityTimer;
function showAudioActivity() {
  if (document.hidden || !joined) return;
  const now = Date.now();
  for (const [id, tile] of tiles) {
    const audio = mesh.media.audioPeers.get(id);
    if (audio?.level > .015 && now - audio.lastReceivedAt < 250) tile.loudUntil = now + 280;
    const active = tile.loudUntil > now && !tile.muted && mesh.peers.get(id)?.microphone === true;
    if (active === tile.active) continue;
    tile.active = active;
    tile.element.classList.toggle('audio-active', active);
  }
}
function renderPeers() {
  const remote = peers.filter(peer => peer.id !== selfId);
  $('tiles').dataset.guests = String(remote.length);
  const ids = new Set(remote.map(peer => peer.id));
  for (const [id, tile] of tiles) if (!ids.has(id)) { tile.element.remove(); tiles.delete(id); }
  if (pinnedId && !ids.has(pinnedId)) pinPeer(null);
  if (joined && remote.length) activityTimer ??= setInterval(showAudioActivity, 125);
  else { clearInterval(activityTimer); activityTimer = null; }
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
      const pin = document.createElement('button');
      pin.className = 'peer-pin'; pin.type = 'button'; pin.title = 'Pin participant';
      pin.setAttribute('aria-pressed', 'false');
      pin.onclick = () => pinPeer(peer.id === pinnedId ? null : peer.id);
      element.append(placeholder, canvas, label, mute, pin); $('tiles').append(element);
      tile = { element, placeholder, canvas, name, flags, mute, pin, muted: false, active: false, loudUntil: 0, frames: 0, seenAt: Date.now() }; tiles.set(peer.id, tile);
    }
    if (tile.name.textContent !== peer.name) {
      tile.name.textContent = peer.name;
      tile.placeholder.textContent = initials(peer.name);
      tile.pin.setAttribute('aria-label', 'Pin ' + peer.name);
    }
    tile.flags.textContent = tile.muted ? 'Muted for you' : peer.microphone === false ? 'Mic off' : '';
    tile.mute.setAttribute('aria-label', `${tile.muted ? 'Unmute' : 'Mute'} ${peer.name} for me`);
    if (peer.camera === false) tile.canvas.hidden = true;
  }
  renderRoomStatus();
}

function renderRoomStatus() {
  const remote = peers.filter(peer => peer.id !== selfId);
  const count = `${remote.length + 1} people in the room`;
  let message = remote.length ? count : 'You’re the first here. Invite someone to join.';
  if (mesh.state === 'reconnecting' || (joined && mesh.state === 'connecting')) message = `${remote.length ? count + ' · ' : ''}Reconnecting to the host…`;
  else if (remote.length) {
    if (mesh.connectivity === 'unreachable') {
      $('room-status').textContent = `${count} · No peer connection is available. Try another network or retry the call.`;
      return;
    }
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
      if (!channelOpen) connecting = true;
      const waitingConnection = unknown && !audio?.received && !video?.decoded && now - tile.seenAt >= MEDIA_GRACE_MS;
      if (waitingVideo && !tile.canvas.hidden) tile.canvas.hidden = true;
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

window.addEventListener('keydown', event => {
  if (event.key !== 'Escape' || !joined || event.defaultPrevented || document.querySelector('dialog[open]')) return;
  if (!$('chat').hidden) setChat(false);
  else if (pinnedId) pinPeer(null);
});
mesh.addEventListener('state', ({ detail }) => {
  if (detail.id) selfId = detail.id;
  if (detail.state === 'error' && joined) { leave(detail.message); return; }
  $('connection').textContent = { connected: 'Connected', connecting: 'Connecting…', reconnecting: 'Reconnecting…',
    disconnected: 'Disconnected', joined: 'In room' }[detail.state] || '';
  $('connection').classList.toggle('online', detail.state === 'joined');
  renderRoomStatus();
});
mesh.addEventListener('peers', ({ detail }) => { peers = detail; renderPeers(); });
mesh.addEventListener('frame', ({ detail: { peerId, frame } }) => {
  try {
    const tile = tiles.get(peerId); if (!tile || peers.find(peer => peer.id === peerId)?.camera === false) return;
    const width = frame.displayWidth || frame.width, height = frame.displayHeight || frame.height;
    if (tile.canvas.width !== width) tile.canvas.width = width;
    if (tile.canvas.height !== height) tile.canvas.height = height;
    tile.canvas.getContext('2d').drawImage(frame, 0, 0); tile.canvas.hidden = false; tile.frames++;
    mesh.markRendered?.(peerId);
    tile.canvas.dataset.frames = String(tile.frames);
  } finally { frame.close(); }
});
mesh.addEventListener('stats', ({ detail }) => {
  if (!joined) return;
  $('resume-audio').hidden = !detail.audioSuspended;
  const elapsed = Math.max(0, Math.floor((Date.now() - startedAt) / 1000));
  const duration = [Math.floor(elapsed / 60), elapsed % 60].map(n => String(n).padStart(2, '0')).join(':');
  if ($('duration').textContent !== duration) $('duration').textContent = duration;
  if ($('mesh-dialog').open) renderStats();
  renderRoomStatus();
});
$('details').onclick = () => {
  $('repair-status').textContent = '';
  renderStats();
  $('mesh-dialog').showModal();
};
$('repair').onclick = () => {
  mesh.repair();
  $('repair-status').textContent = 'Checking peer links and requesting fresh video…';
};
function renderStats() {
  const detail = mesh.stats;
  const open = id => mesh.links.get(id)?.channel?.readyState === 'open';
  $('links').textContent = [...mesh.neighbors].filter(open).length + '/' + mesh.neighbors.size;
  $('ttl').textContent = mesh.gossipTtl ?? '—';
  $('forwarded').textContent = detail.forwarded.toLocaleString();
  $('repair').disabled = !mesh.neighbors.size;
  $('peer-list').replaceChildren(...peers.map(peer => {
    const row = document.createElement('li'), status = document.createElement('span');
    const recent = peer.lastSeen && Date.now() - peer.lastSeen < 7000;
    status.textContent = mesh.neighbors.has(peer.id) ? (open(peer.id) ? 'Direct' : 'Connecting') : recent ? 'Via mesh' : 'Waiting';
    row.append(peer.name, status);
    return row;
  }));
  const links = mesh.latestTransportStats?.links || [];
  const rtt = links.map(link => link.rttMs).filter(Number.isFinite);
  const rate = key => {
    const values = links.map(link => link[key]).filter(Number.isFinite);
    if (!values.length) return null;
    const value = values.reduce((sum, entry) => sum + entry, 0);
    return value >= 1_000_000 ? `${(value / 1_000_000).toFixed(1)} Mbps` : `${Math.round(value / 1000)} kbps`;
  };
  const up = rate('sendBitsPerSecond'), down = rate('receiveBitsPerSecond');
  $('stats').textContent = mesh.peers.size
    ? `${detail.receivedVideo} video frames · ${detail.receivedAudio} audio blocks` +
      (rtt.length ? ` · ${Math.max(...rtt).toFixed(1)} ms RTT` : '') + (up && down ? ` · ↑ ${up} ↓ ${down}` : '')
    : 'Peer links appear when another person joins.';
}
mesh.addEventListener('error', ({ detail }) => {
  if (joined) toast(detail.message);
});

// Runtime observations for the real-browser acceptance harness.
window.__kingrt = { mesh, get peers() { return peers; }, get joined() { return joined; }, get stream() { return stream; } };

let unread = 0;
function setChat(open) {
  unread = 0;
  $('unread').hidden = true;
  $('toggle-chat').setAttribute('aria-expanded', String(open));
  $('chat').hidden = !open;
  if (open) {
    $('messages').scrollTop = $('messages').scrollHeight;
    $('message').focus();
  } else if (joined) $('toggle-chat').focus();
}
$('toggle-chat').onclick = () => setChat($('chat').hidden);
$('close-chat').onclick = () => setChat(false);

function appendMessage(author, text) {
  const log = $('messages');
  const follow = log.scrollHeight - log.scrollTop - log.clientHeight < 32;
  const row = document.createElement('p');
  const name = document.createElement('strong');
  name.textContent = author;
  row.append(name, text);
  log.append(row);
  if (log.childElementCount > 200) log.firstElementChild.remove();
  if (follow) log.scrollTop = log.scrollHeight;
  if ($('chat').hidden) { $('unread').textContent = String(++unread); $('unread').hidden = false; }
}
mesh.addEventListener('chat', ({ detail }) => {
  if (!joined) return;
  const peer = peers.find(value => value.id === detail.peerId);
  if (peer) appendMessage(peer.name, detail.text);
});
$('chat-form').onsubmit = async event => {
  event.preventDefault();
  const input = $('message'), draft = input.value, text = draft.trim();
  if (!joined || !text || $('send').disabled) return;
  if (![...mesh.links.values()].some(link => link.channel?.readyState === 'open')) {
    $('chat-status').textContent = 'Wait for a peer to connect, then try again.';
    return;
  }
  const session = mesh.session;
  $('send').disabled = true;
  $('chat-status').textContent = '';
  const accepted = await mesh.publish({ kind: KIND.CHAT, payload: new TextEncoder().encode(text) });
  if (!joined || session !== mesh.session) return;
  $('send').disabled = false;
  if (!accepted) {
    $('chat-status').textContent = 'Could not queue the message for every link. Check your connection and retry.';
    return;
  }
  appendMessage('You', text);
  if (input.value === draft) input.value = '';
  if (!$('chat').hidden) input.focus();
};
