import { MediaRuntime } from './media.js';
import { KIND, SeenPackets, FrameAssembler, fragmentFrame, parsePacket, forwardPacket, isPeerId, isAudioKind } from './packet.js';
import { selectAudioCodec } from './codecs/opus.js';

const decoder = new TextDecoder();
const encoder = new TextEncoder();
const MAX_BUFFER = 256 * 1024;
export const RUNTIME_VERSION = 'core-v3-opus';
const rtcError = error => {
  const message = String(error?.message || '').split(/[\r\n]/, 1)[0].slice(0, 240);
  return { reason: error?.name || 'RTCError', message: /(?:^|\s)(?:v=0|a=|m=)|candidate:/i.test(message) ? 'RTC operation failed; signaling text omitted' : message };
};
const candidateType = candidate => {
  const value = candidate?.type || /(?:^|\s)typ\s+(host|srflx|prflx|relay)(?:\s|$)/.exec(candidate?.candidate || '')?.[1];
  return ['host', 'srflx', 'prflx', 'relay'].includes(value) ? value : 'unknown';
};
export function normalizeCapabilities(value) {
  if (!value || typeof value.vp8 !== 'boolean' || value.audio?.pcm !== true) return null;
  const encode = value.audio.opus?.encode, decode = value.audio.opus?.decode;
  if (![encode, decode].every(rates => Array.isArray(rates) && rates.length <= 2 && new Set(rates).size === rates.length && rates.every(rate => rate === 16000 || rate === 48000))) return null;
  return { vp8: value.vp8, audio: { pcm: true, opus: { encode: [...encode].sort(), decode: [...decode].sort() } } };
}
export function summarizeDescription(description) {
  if (!description || typeof description.sdp !== 'string') return null;
  const lines = description.sdp.split(/\r?\n/);
  const applications = lines.filter(line => line.startsWith('m=application '));
  const rejectedApplications = applications.filter(line => /^m=application 0(?:\s|$)/.test(line)).length;
  return { type: description.type, applicationSections: applications.length, rejectedApplications,
    activeApplications: applications.length - rejectedApplications,
    hasSctpPort: lines.some(line => line.startsWith('a=sctp-port:')), hasSctpMap: lines.some(line => line.startsWith('a=sctpmap:')),
    embeddedCandidates: lines.filter(line => line.startsWith('a=candidate:')).length,
    hasIceCredentials: lines.some(line => line.startsWith('a=ice-ufrag:')) && lines.some(line => line.startsWith('a=ice-pwd:')),
    trickle: lines.some(line => /^a=ice-options:.*\btrickle\b/.test(line)) };
}

export class MeshClient extends EventTarget {
  constructor(callbacks = {}) {
    super();
    this.callbacks = callbacks;
    this.runtimeVersion = RUNTIME_VERSION;
    this.state = 'idle';
    this.id = null;
    this.peers = new Map();
    this.links = new Map();
    this.neighbors = new Set();
    this.seen = new SeenPackets();
    this.assembler = new FrameAssembler();
    this.sequences = { audio: 0, video: 0, presence: 0 };
    this.stats = { receivedAudio: 0, receivedVideo: 0, forwarded: 0, sentBytes: 0, receivedBytes: 0, dropped: 0, neighbors: 0, channels: 0, participants: 0, decodedAudio: 0, decodedVideo: 0 };
    this.repairTimes = new Map();
    this.repairFailures = new Map();
    this.linkGenerations = new Map();
    this.renderTimes = new Map();
    this.transportPrevious = new Map();
    this.diagnosticHistory = [];
    this.diagnosticTimes = new Map();
    this.diagnosticCounts = {};
    this.session = 0;
    this.joinCapabilities = false;
    this.sendQuality = { videoDropped: 0, audioDropped: 0 };
  }

  emit(type, detail) {
    this.dispatchEvent(new CustomEvent(type, { detail }));
    const callback = this.callbacks[`on${type[0].toUpperCase()}${type.slice(1)}`];
    callback?.(detail);
  }

  diagnostic(event, detail = {}, interval = 0) {
    this.diagnosticCounts[event] = (this.diagnosticCounts[event] || 0) + 1;
    const key = `${event}:${detail.peerId || ''}:${detail.reason || ''}`;
    const now = Date.now();
    if (interval && now - (this.diagnosticTimes.get(key) || 0) < interval) return;
    this.diagnosticTimes.set(key, now);
    if (this.diagnosticTimes.size > 256) this.diagnosticTimes.delete(this.diagnosticTimes.keys().next().value);
    const entry = { at: now, event, ...detail };
    this.diagnosticHistory.push(entry);
    if (this.diagnosticHistory.length > 256) this.diagnosticHistory.shift();
    this.emit('diagnostic', entry);
  }

  setState(state, message) { this.state = state; this.diagnostic('state', { state }); this.emit('state', { state, message, id: this.id, room: this.room }); }

  markRendered(peerId) { if (this.peers.has(peerId)) this.renderTimes.set(peerId, Date.now()); }

  diagnostics() {
    return {
      at: Date.now(), runtimeVersion: this.runtimeVersion, state: this.state, id: this.id, epoch: this.epoch,
      visibility: typeof document === 'undefined' ? null : document.visibilityState,
      signalingState: this.socket?.readyState ?? null,
      stats: { ...this.stats }, counters: { ...this.diagnosticCounts },
      links: [...this.links.values()].map(record => ({ peerId: record.id, connectionState: record.pc.connectionState,
        iceConnectionState: record.pc.iceConnectionState, signalingState: record.pc.signalingState,
        iceGatheringState: record.pc.iceGatheringState, localDescriptionType: record.pc.localDescription?.type ?? null,
        remoteDescriptionType: record.pc.remoteDescription?.type ?? null, offerStage: record.offerStage ?? null,
        hasGeneration: typeof record.link === 'string',
        localDescription: summarizeDescription(record.pc.localDescription), remoteDescription: summarizeDescription(record.pc.remoteDescription),
        candidates: record.ice ? { ...record.ice, localTypes: { ...record.ice.localTypes }, remoteTypes: { ...record.ice.remoteTypes } } : null,
        channelState: record.channel?.readyState || null, bufferedAmount: record.channel?.bufferedAmount ?? 0,
        ageMs: Date.now() - record.created })),
      peers: [...this.peers.values()].map(peer => ({ id: peer.id, microphone: peer.microphone, camera: peer.camera,
        muted: this.isPeerMuted(peer.id),
        lastPresenceAt: peer.lastSeen ?? null, lastRenderedAt: this.renderTimes.get(peer.id) ?? null })),
      media: this.media?.diagnostics() ?? null,
      recent: this.diagnosticHistory.slice(-40),
    };
  }

  async getTransportStats() {
    const session = this.session, media = this.media;
    const results = await Promise.allSettled([...this.links].map(async ([peerId, record]) => {
      const report = await record.pc.getStats();
      if (this.links.get(peerId) !== record || record.closed) return null;
      const values = [...report.values()];
      const transport = values.find(value => value.type === 'transport' && value.selectedCandidatePairId);
      const pair = transport ? report.get(transport.selectedCandidatePairId) :
        values.find(value => value.type === 'candidate-pair' && value.state === 'succeeded' && (value.nominated || value.selected));
      const base = { peerId, connectionState: record.pc.connectionState, selected: Boolean(pair),
        rttMs: null, bytesSent: null, bytesReceived: null, intervalMs: null,
        sendBytesPerSecond: null, receiveBytesPerSecond: null, sendBitsPerSecond: null, receiveBitsPerSecond: null,
        localCandidateType: null, remoteCandidateType: null, protocol: null, availableOutgoingBitsPerSecond: null };
      if (!pair) return base;
      const finite = value => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
      const local = report.get(pair.localCandidateId), remote = report.get(pair.remoteCandidateId);
      const type = candidate => ['host', 'srflx', 'prflx', 'relay'].includes(candidate?.candidateType) ? candidate.candidateType : null;
      const bytesSent = finite(pair.bytesSent), bytesReceived = finite(pair.bytesReceived);
      const timestamp = finite(pair.timestamp) ?? performance.now();
      const previous = this.transportPrevious.get(peerId);
      const sample = { pc: record.pc, pairId: pair.id, timestamp, bytesSent, bytesReceived };
      Object.assign(base, { state: pair.state, bytesSent, bytesReceived,
        rttMs: finite(pair.currentRoundTripTime) === null ? null : pair.currentRoundTripTime * 1000,
        localCandidateType: type(local), remoteCandidateType: type(remote),
        protocol: ['udp', 'tcp'].includes(local?.protocol?.toLowerCase()) ? local.protocol.toLowerCase() : null,
        availableOutgoingBitsPerSecond: finite(pair.availableOutgoingBitrate) });
      if (previous?.pc === record.pc && previous.pairId === pair.id && timestamp > previous.timestamp) {
        base.intervalMs = timestamp - previous.timestamp;
        if (bytesSent !== null && previous.bytesSent !== null && bytesSent >= previous.bytesSent) base.sendBytesPerSecond = (bytesSent - previous.bytesSent) * 1000 / base.intervalMs;
        if (bytesReceived !== null && previous.bytesReceived !== null && bytesReceived >= previous.bytesReceived) base.receiveBytesPerSecond = (bytesReceived - previous.bytesReceived) * 1000 / base.intervalMs;
        base.sendBitsPerSecond = base.sendBytesPerSecond === null ? null : base.sendBytesPerSecond * 8;
        base.receiveBitsPerSecond = base.receiveBytesPerSecond === null ? null : base.receiveBytesPerSecond * 8;
      }
      if (!previous || previous.pc !== record.pc || previous.pairId !== pair.id || timestamp > previous.timestamp) this.transportPrevious.set(peerId, sample);
      return base;
    }));
    const links = [];
    for (const result of results) {
      if (result.status === 'fulfilled') { if (result.value) links.push(result.value); }
      else this.diagnostic('transport-stats-error', { reason: result.reason?.name || 'stats-unavailable' }, 5000);
    }
    const rtts = links.map(link => link.rttMs).filter(Number.isFinite);
    if (rtts.length && session === this.session && media && this.media === media) media.setNetworkRtt(Math.max(...rtts));
    return { at: Date.now(), links };
  }

  sampleSendQuality() {
    if (!this.media) return;
    const pressure = this.sendQuality;
    this.sendQuality = { videoDropped: 0, audioDropped: 0 };
    pressure.maxBufferedAmount = Math.max(0, ...[...this.links.values()].filter(record => record.channel?.readyState === 'open').map(record => record.channel.bufferedAmount));
    this.media.updateSendPressure(pressure);
    if (this.qualitySample) return;
    const token = { session: this.session, media: this.media };
    this.qualitySample = token;
    this.getTransportStats().catch(error => {
      if (this.qualitySample === token) this.diagnostic('quality-sample-error', { reason: error.name || 'stats-unavailable' }, 5000);
    }).finally(() => { if (this.qualitySample === token) this.qualitySample = null; });
  }

  async join({ url = location.href, room = 'friends', name = 'Guest', stream }) {
    const cleanup = this.leave();
    const request = this.session;
    await cleanup;
    if (request !== this.session) throw new DOMException('Joining the room was canceled', 'AbortError');
    if (!stream || typeof stream.getTracks !== 'function') throw new TypeError('A local media stream is required');
    const endpoint = new URL(url, location.href);
    endpoint.protocol = endpoint.protocol === 'https:' || endpoint.protocol === 'wss:' ? 'wss:' : 'ws:';
    endpoint.pathname = '/signal'; endpoint.search = ''; endpoint.hash = '';
    this.url = endpoint.href;
    this.room = room;
    this.name = name;
    this.wantConnected = true;
    this.session++;
    const session = this.session;
    this.reconnectAttempt = 0;
    this.stats = { receivedAudio: 0, receivedVideo: 0, forwarded: 0, sentBytes: 0, receivedBytes: 0, dropped: 0, neighbors: 0, channels: 0, participants: 0, decodedAudio: 0, decodedVideo: 0 };
    this.sequences = { audio: 0, video: 0, presence: 0 };
    this.media = new MediaRuntime({
      onEncoded: frame => this.publish(frame),
      onFrame: (peerId, frame) => {
        if (!this.peers.has(peerId)) { frame.close(); return; }
        this.emit('frame', { peerId, frame });
      },
      onError: message => this.emit('error', { message }),
      onStats: () => this.emitStats(),
      onCapabilities: () => { this.chooseAudioCodec(); this.chooseVideoCodec(); this.publishCapabilities(); this.publishPresence(); },
      onDiagnostic: (event, detail) => this.diagnostic(event, detail, 5000),
    });
    this.setState('connecting', 'Starting camera and microphone');
    try {
      await this.media.start(stream);
      if (session !== this.session || !this.wantConnected) throw new DOMException('Joining the room was canceled', 'AbortError');
      await this.discoverCapabilities(session);
      if (session !== this.session || !this.wantConnected) throw new DOMException('Joining the room was canceled', 'AbortError');
      this.lastConnectionCheck = Date.now(); this.repairGraceUntil = 0;
      this.statsTimer = setInterval(() => {
        this.assembler.prune(); this.seen.prune();
        this.media?.checkCaptureHealth(); this.sampleSendQuality(); this.emitStats(); this.checkConnections();
      }, 1000);
      this.presenceTimer = setInterval(() => this.publishPresence(), 2000);
      return await new Promise((resolve, reject) => {
        this.initialJoin = { resolve, reject };
        this.joinTimeout = setTimeout(() => {
          if (this.initialJoin) { this.initialJoin.reject(new Error('The coordinator could not be reached. Check the server address.')); this.initialJoin = null; }
        }, 12000);
        this.connect(session);
      });
    } catch (error) {
      // A denied or timed-out first join owns no room and must leave no capture
      // pipeline, timers, or reconnect attempt behind. The caller keeps its
      // original stream so the lobby preview and a deliberate retry still work.
      if (session === this.session) { await this.leave(); this.setState('error', error.message); }
      throw error;
    }
  }

  connect(session, refreshCapabilities = false) {
    if (!this.wantConnected || session !== this.session) return;
    if (refreshCapabilities) {
      this.discoverCapabilities(session).then(() => {
        if (this.wantConnected && session === this.session) this.connect(session);
      });
      return;
    }
    this.setState(this.reconnectAttempt ? 'reconnecting' : 'connecting', 'Connecting to room coordinator');
    const socket = new WebSocket(this.url);
    this.socket = socket;
    socket.onopen = () => {
      if (socket !== this.socket || !this.wantConnected) { socket.close(); return; }
      const capabilities = this.joinCapabilities ? this.localCapabilities() : null;
      this.lastCapabilitiesSent = capabilities ? JSON.stringify(capabilities) : null;
      this.sendSignal({ type: 'join', room: this.room, name: this.name, protocol: 2, ...(capabilities ? { capabilities } : {}) });
      this.diagnostic('signaling-open');
    };
    socket.onmessage = ({ data }) => {
      if (socket !== this.socket || typeof data !== 'string' || data.length > 128 * 1024) return;
      try { this.handleMessage(JSON.parse(data)); }
      catch (error) { this.emit('error', { message: `Coordinator message: ${error.message}` }); }
    };
    socket.onerror = () => { /* onclose owns reconnection and avoids duplicate retries. */ };
    socket.onclose = event => {
      if (socket !== this.socket) return;
      this.socket = null;
      this.diagnostic('signaling-close', { code: event.code });
      for (const id of [...this.links.keys()]) this.closeLink(id);
      for (const id of this.peers.keys()) this.media?.removePeer(id);
      this.peers.clear(); this.neighbors.clear(); this.id = null;
      this.emitPeers();
      if (!this.wantConnected || session !== this.session) return;
      if (event.code === 1008 || event.code === 4000 || event.code === 4003) {
        this.wantConnected = false;
        const message = event.reason || 'The coordinator rejected this room connection';
        this.setState('error', message);
        this.initialJoin?.reject(new Error(message)); this.initialJoin = null;
        clearTimeout(this.joinTimeout);
        return;
      }
      this.setState('reconnecting', 'Connection lost. Reconnecting to the coordinator');
      const delay = Math.min(10000, 500 * 2 ** Math.min(this.reconnectAttempt++, 5)) + Math.random() * 250;
      this.diagnostic('signaling-retry', { delayMs: Math.round(delay) });
      this.reconnectTimer = setTimeout(() => this.connect(session, true), delay);
    };
  }

  sendSignal(message) {
    if (this.socket?.readyState !== WebSocket.OPEN || this.socket.bufferedAmount >= 256 * 1024) return false;
    try { this.socket.send(JSON.stringify(message)); return true; }
    catch { this.diagnostic('signaling-send-error', { reason: 'socket-send' }, 5000); return false; }
  }

  localCapabilities() { return normalizeCapabilities(this.media?.capabilities); }

  async discoverCapabilities(session) {
    this.joinCapabilities = false;
    const controller = new AbortController(); this.configAbort = controller;
    const timer = setTimeout(() => controller.abort(), 1500);
    try {
      const endpoint = new URL(this.url); endpoint.protocol = endpoint.protocol === 'wss:' ? 'https:' : 'http:'; endpoint.pathname = '/api/config';
      const response = await fetch(endpoint, { signal: controller.signal, cache: 'no-store' });
      if (response.ok) {
        const config = await response.json();
        if (session === this.session && this.wantConnected) this.joinCapabilities = config.joinCapabilities === true;
      }
    } catch { /* Older heads accept the original join and gossip capabilities. */ }
    finally { clearTimeout(timer); if (this.configAbort === controller) this.configAbort = null; }
  }

  applyCapabilities(peer, value) {
    const capabilities = normalizeCapabilities(value);
    if (!capabilities) return false;
    peer.capabilities = capabilities; peer.vp8 = capabilities.vp8; peer.audio = capabilities.audio;
    return true;
  }

  publishCapabilities() {
    if (!this.joinCapabilities || !this.id) return;
    const capabilities = this.localCapabilities(), serialized = capabilities && JSON.stringify(capabilities);
    if (!serialized || serialized === this.lastCapabilitiesSent) return;
    if (this.sendSignal({ type: 'capabilities', capabilities })) this.lastCapabilitiesSent = serialized;
  }

  handleMessage(message) {
    if (!message || typeof message.type !== 'string') return;
    if (message.type === 'welcome') {
      if (message.protocol !== 2) {
        const error = new Error('This coordinator uses an older app protocol. Update the host and refresh this page.');
        this.initialJoin?.reject(error); this.initialJoin = null; this.emit('error', { message: error.message }); return;
      }
      if (!isPeerId(message.id)) throw new Error('Invalid participant ID');
      this.id = message.id;
      this.epoch = -1;
      this.reconnectAttempt = 0;
      this.joinCapabilities = message.joinCapabilities === true;
      this.iceServers = Array.isArray(message.iceServers) ? message.iceServers : [];
      this.reconcile(message);
      this.publishCapabilities();
      this.setState('joined', 'Connected to the room');
      clearTimeout(this.joinTimeout);
      this.initialJoin?.resolve({ id: this.id, room: this.room }); this.initialJoin = null;
    } else if (message.type === 'topology') this.reconcile(message);
    else if (message.type === 'capabilities') {
      const peer = this.peers.get(message.id);
      if (peer && this.applyCapabilities(peer, message.capabilities)) { this.chooseVideoCodec(); this.chooseAudioCodec(); this.emitPeers(); }
    }
    else if (message.type === 'signal') this.receiveSignal(message).catch(error => {
      // Late messages belonging to closed edges are normal during repairs.
      if (this.neighbors.has(message.from)) this.emit('error', { message: `Peer connection: ${error.message}` });
    });
    else if (message.type === 'error') {
      const text = message.message || message.error || 'Room coordinator error';
      this.emit('error', { message: text });
      if (this.initialJoin && !this.id) { this.initialJoin.reject(new Error(text)); this.initialJoin = null; clearTimeout(this.joinTimeout); }
    } else if (message.type === 'ping') this.sendSignal({ type: 'pong' });
    else if (message.type === 'reset' && this.neighbors.has(message.peer)) {
      this.closeLink(message.peer); this.ensureLink(message.peer);
    }
  }

  reconcile(message) {
    if (!this.id || !Array.isArray(message.peers) || !Array.isArray(message.neighbors)) return;
    if (Number.isFinite(message.epoch) && message.epoch < this.epoch) return;
    this.epoch = message.epoch ?? this.epoch;
    const nextPeers = new Map();
    for (const value of message.peers.slice(0, 32)) {
      if (!value || !isPeerId(value.id) || value.id === this.id) continue;
      const previous = this.peers.get(value.id);
      const peer = { ...previous, id: value.id, name: String(value.name || 'Guest').slice(0, 40) };
      if (value.capabilities) this.applyCapabilities(peer, value.capabilities);
      nextPeers.set(value.id, peer);
    }
    for (const id of this.peers.keys()) if (!nextPeers.has(id)) { this.media?.removePeer(id); this.assembler.removeOrigin(id); this.repairTimes.delete(id); this.repairFailures.delete(id); this.renderTimes.delete(id); }
    this.peers = nextPeers;
    this.neighbors = new Set(message.neighbors.filter(id => id !== this.id && this.peers.has(id)).slice(0, 4));
    this.linkGenerations = new Map([...this.neighbors].map(id => [id, message.links?.[id]]));
    for (const [id, record] of this.links) if (!this.neighbors.has(id) || record.link !== this.linkGenerations.get(id)) this.closeLink(id);
    for (const id of this.neighbors) this.ensureLink(id);
    this.media?.requestKeyFrame();
    this.chooseVideoCodec();
    this.chooseAudioCodec();
    this.media?.setRoomSize(this.peers.size + 1);
    this.emitPeers();
    this.publishPresence();
    this.diagnostic('topology', { epoch: this.epoch, participants: this.peers.size + 1, neighbors: this.neighbors.size, connected: message.connected !== false });
  }

  ensureLink(id) {
    if (this.links.has(id) || !this.neighbors.has(id)) return this.links.get(id);
    const pc = new RTCPeerConnection({ iceServers: this.iceServers || [], bundlePolicy: 'max-bundle' });
    const record = { id, pc, channel: null, link: this.linkGenerations.get(id), candidates: [], created: Date.now(), closed: false,
      ice: { generated: 0, sent: 0, gatherEndEvents: 0, gated: 0, serializationErrors: 0, received: 0, queued: 0, applied: 0, rejected: 0, stale: 0, localTypes: {}, remoteTypes: {} } };
    this.links.set(id, record);
    this.diagnostic('link-create', { peerId: id });
    pc.onicecandidate = ({ candidate }) => {
      if (!candidate) {
        record.ice.gatherEndEvents++;
        this.diagnostic('candidate-gathering-end', { peerId: id, generated: record.ice.generated, sent: record.ice.sent });
        return;
      }
      record.ice.generated++;
      const type = candidateType(candidate);
      record.ice.localTypes[type] = (record.ice.localTypes[type] || 0) + 1;
      if (record.closed || !record.link) { record.ice.gated++; this.diagnostic('candidate-local-gated', { peerId: id, reason: record.closed ? 'closed' : 'missing-generation', candidateType: type }); return; }
      try {
        const sent = this.sendSignal({ type: 'signal', to: id, link: record.link, candidate: candidate.toJSON() });
        if (sent) record.ice.sent++;
        this.diagnostic('candidate-local', { peerId: id, candidateType: type, sent });
      } catch (error) { record.ice.serializationErrors++; this.diagnostic('candidate-local-error', { peerId: id, ...rtcError(error) }); }
    };
    pc.onicegatheringstatechange = () => {
      if (!record.closed) this.diagnostic('ice-gathering-state', { peerId: id, state: pc.iceGatheringState,
        generated: record.ice.generated, sent: record.ice.sent, description: summarizeDescription(pc.localDescription) });
    };
    pc.onicecandidateerror = event => { if (!record.closed) this.diagnostic('candidate-gathering-error', { peerId: id, code: event.errorCode }); };
    pc.onconnectionstatechange = () => {
      if (record.closed) return;
      this.diagnostic('link-state', { peerId: id, connectionState: pc.connectionState, iceConnectionState: pc.iceConnectionState });
      if (pc.connectionState === 'failed') this.requestRepair(id);
      else if (pc.connectionState === 'disconnected') {
        clearTimeout(record.disconnectTimer);
        record.disconnectTimer = setTimeout(() => { if (pc.connectionState === 'disconnected') this.requestRepair(id); }, 4000);
      } else if (pc.connectionState === 'connected') clearTimeout(record.disconnectTimer);
      this.emitPeers();
    };
    pc.oniceconnectionstatechange = () => { if (!record.closed) this.diagnostic('ice-state', { peerId: id, iceConnectionState: pc.iceConnectionState }); };
    pc.ondatachannel = ({ channel }) => {
      if (record.closed || record.channel) { channel.close(); return; }
      this.attachChannel(record, channel);
    };
    if (this.id < id) {
      this.attachChannel(record, pc.createDataChannel('king-media-v1', { ordered: false, maxRetransmits: 0 }));
      this.createOffer(record);
    }
    return record;
  }

  async createOffer(record) {
    const { pc, id } = record;
    record.offerStage = 'create-offer';
    this.diagnostic('offer-start', { peerId: id });
    record.offerTimer = setTimeout(() => {
      if (!record.closed && record.offerStage !== 'description-sent') this.diagnostic('offer-stalled', { peerId: id, stage: record.offerStage, signalingState: pc.signalingState });
    }, 4000);
    try {
      const offer = await pc.createOffer();
      if (record.closed) return;
      this.diagnostic('offer-created', { peerId: id, description: summarizeDescription(offer) });
      record.offerStage = 'set-local-description'; this.diagnostic('set-local-start', { peerId: id });
      await pc.setLocalDescription(offer);
      if (record.closed) return;
      this.diagnostic('set-local-complete', { peerId: id, type: pc.localDescription?.type, description: summarizeDescription(pc.localDescription) });
      const sent = this.sendSignal({ type: 'signal', to: id, link: record.link, description: pc.localDescription.toJSON() });
      record.offerStage = sent ? 'description-sent' : 'description-not-sent';
      this.diagnostic('description-sent', { peerId: id, type: 'offer', sent });
    } catch (error) {
      if (!record.closed) { this.diagnostic('offer-error', { peerId: id, stage: record.offerStage, ...rtcError(error) }); this.requestRepair(id); }
    } finally { clearTimeout(record.offerTimer); }
  }

  attachChannel(record, channel) {
    record.channel = channel;
    channel.binaryType = 'arraybuffer';
    channel.bufferedAmountLowThreshold = 64 * 1024;
    channel.onopen = () => {
      if (record.closed) { channel.close(); return; }
      this.diagnostic('channel-open', { peerId: record.id });
      this.repairFailures.delete(record.id);
      this.publishPresence(); this.media?.requestKeyFrame(); this.emitPeers(); this.emitStats();
    };
    channel.onmessage = ({ data }) => {
      if (!record.closed && data instanceof ArrayBuffer) this.receivePacket(record.id, data);
    };
    channel.onerror = () => { if (!record.closed) { this.diagnostic('channel-error', { peerId: record.id }); this.requestRepair(record.id); } };
    channel.onclose = () => { if (!record.closed) this.diagnostic('channel-close', { peerId: record.id }); if (!record.closed && this.wantConnected) this.requestRepair(record.id); this.emitPeers(); };
  }

  async receiveSignal(message) {
    const id = message.from;
    if (!this.id || !this.neighbors.has(id)) return;
    const generation = message.link;
    if (!generation || generation !== this.linkGenerations.get(id)) {
      const record = this.links.get(id); if (record?.ice) record.ice.stale++;
      this.diagnostic('signal-rejected', { peerId: id, reason: 'stale-generation' }, 5000); return;
    }
    let record = this.ensureLink(id);
    if (message.description) {
      const description = message.description;
      if (!['offer', 'answer'].includes(description.type)) return;
      if (description.type === 'offer') {
        if (id > this.id) return;
      } else if (generation && record.link && generation !== record.link) return;
      if (record.closed) return;
      this.diagnostic('set-remote-start', { peerId: id, type: description.type, description: summarizeDescription(description) });
      await record.pc.setRemoteDescription(description);
      if (record.closed) return;
      this.diagnostic('set-remote-complete', { peerId: id, type: description.type, description: summarizeDescription(record.pc.remoteDescription) });
      const queued = record.candidates.splice(0);
      for (const item of queued) if (!item.link || !record.link || item.link === record.link) await this.applyCandidate(record, item.candidate);
      if (description.type === 'offer') {
        this.diagnostic('answer-start', { peerId: id });
        const answer = await record.pc.createAnswer();
        if (record.closed) return;
        this.diagnostic('answer-created', { peerId: id, description: summarizeDescription(answer) });
        await record.pc.setLocalDescription(answer);
        if (!record.closed) {
          const sent = this.sendSignal({ type: 'signal', to: id, link: record.link, description: record.pc.localDescription.toJSON() });
          this.diagnostic('description-sent', { peerId: id, type: 'answer', sent });
        }
      }
    } else if (message.candidate) {
      record.ice.received++;
      const type = candidateType(message.candidate);
      record.ice.remoteTypes[type] = (record.ice.remoteTypes[type] || 0) + 1;
      this.diagnostic('candidate-received', { peerId: id, candidateType: type });
      if (generation && record.link && generation !== record.link) return;
      if (!record.pc.remoteDescription) {
        if (record.candidates.length < 64) {
          record.candidates.push({ candidate: message.candidate, link: generation }); record.ice.queued++;
          this.diagnostic('candidate-queued', { peerId: id, queued: record.candidates.length });
        } else { record.ice.rejected++; this.diagnostic('candidate-rejected', { peerId: id, reason: 'queue-limit' }); }
      } else await this.applyCandidate(record, message.candidate);
    }
  }

  async applyCandidate(record, candidate) {
    try {
      await record.pc.addIceCandidate(candidate);
      if (!record.closed) { record.ice.applied++; this.diagnostic('candidate-applied', { peerId: record.id, candidateType: candidateType(candidate) }); }
    } catch (error) {
      if (!record.closed) { record.ice.rejected++; this.diagnostic('candidate-rejected', { peerId: record.id, ...rtcError(error) }); }
    }
  }

  closeLink(id) {
    const record = this.links.get(id);
    if (!record) return;
    record.closed = true;
    clearTimeout(record.disconnectTimer);
    clearTimeout(record.offerTimer);
    record.pc.onicecandidate = null; record.pc.onconnectionstatechange = null; record.pc.oniceconnectionstatechange = null; record.pc.ondatachannel = null;
    record.pc.onicegatheringstatechange = null; record.pc.onicecandidateerror = null;
    if (record.channel) { record.channel.onopen = null; record.channel.onmessage = null; record.channel.onerror = null; record.channel.onclose = null; record.channel.close(); }
    record.pc.close();
    this.links.delete(id);
    this.transportPrevious.delete(id);
    this.diagnostic('link-close', { peerId: id });
  }

  requestRepair(id) {
    if (!this.wantConnected || !this.neighbors.has(id)) return;
    const now = Date.now();
    this.observeRuntimeStall(now);
    const previous = this.repairFailures.get(id);
    const backoff = Math.min(30000, 4000 * 2 ** Math.min(previous?.count || 0, 3));
    if (now < (this.repairGraceUntil || 0) || now - (this.repairTimes.get(id) || 0) < backoff) return;
    if (!this.sendSignal({ type: 'repair', peer: id })) return;
    this.repairTimes.set(id, now);
    this.repairFailures.set(id, { count: (previous?.count || 0) + 1, at: now });
    this.diagnostic('repair-request', { peerId: id });
  }

  observeRuntimeStall(now = Date.now()) {
    if (this.lastConnectionCheck && now - this.lastConnectionCheck > 2500) {
      this.repairGraceUntil = Math.max(this.repairGraceUntil || 0, now + 10000);
      this.diagnostic('runtime-stall', { delayMs: now - this.lastConnectionCheck, repairGraceMs: 10000 }, 5000);
      this.lastConnectionCheck = now;
    }
  }

  repair() {
    for (const id of this.neighbors) this.requestRepair(id);
    this.media?.requestKeyFrame();
  }

  checkConnections() {
    this.observeRuntimeStall();
    this.lastConnectionCheck = Date.now();
    for (const [id, record] of this.links) {
      if (record.channel?.readyState !== 'open' && Date.now() - record.created > 30000) this.requestRepair(id);
    }
  }

  sendPacket(buffer, except = null, forwarding = false) {
    const kind = new Uint8Array(buffer)[3];
    for (const [id, record] of this.links) {
      const channel = record.channel;
      if (id === except || channel?.readyState !== 'open') continue;
      // Reserve transport headroom for sound and presence before admitting
      // more video. Audio remains bounded even when a keyframe is dropped.
      if (channel.bufferedAmount > (isAudioKind(kind) || kind === KIND.PRESENCE ? MAX_BUFFER : MAX_BUFFER / 4)) {
        this.stats.dropped++;
        if (isAudioKind(kind)) this.sendQuality.audioDropped++;
        else if (kind === KIND.VP8 || kind === KIND.JPEG) this.sendQuality.videoDropped++;
        this.diagnostic('send-drop', { peerId: id, reason: 'backpressure', kind, bufferedAmount: channel.bufferedAmount }, 5000); continue;
      }
      try { channel.send(buffer); this.stats.sentBytes += buffer.byteLength; if (forwarding) this.stats.forwarded++; }
      catch {
        this.stats.dropped++;
        if (isAudioKind(kind)) this.sendQuality.audioDropped++;
        else if (kind === KIND.VP8 || kind === KIND.JPEG) this.sendQuality.videoDropped++;
        this.diagnostic('send-drop', { peerId: id, reason: 'channel-send', kind }, 5000);
      }
    }
  }

  publish(frame) {
    if (!this.id || !this.wantConnected) return;
    const group = isAudioKind(frame.kind) ? 'audio' : frame.kind === KIND.PRESENCE ? 'presence' : 'video';
    const sequence = this.sequences[group]++ >>> 0;
    let packets;
    try { packets = fragmentFrame({ ...frame, origin: this.id, sequence }); }
    catch { this.stats.dropped++; return; }
    for (const packet of packets) this.sendPacket(packet);
  }

  receivePacket(from, buffer) {
    this.stats.receivedBytes += buffer.byteLength;
    const packet = parsePacket(buffer);
    if (!packet) { this.diagnostic('packet-rejected', { peerId: from, reason: 'invalid-envelope' }, 5000); return; }
    if (packet.origin === this.id) return;
    if (!this.peers.has(packet.origin)) { this.diagnostic('packet-rejected', { peerId: from, reason: 'unknown-origin' }, 5000); return; }
    if (!this.seen.accept(packet.id)) return;
    const forwarded = forwardPacket(buffer);
    if (forwarded) this.sendPacket(forwarded, from, true);
    const frame = this.assembler.push(packet);
    if (!frame) return;
    if (frame.kind === KIND.PRESENCE) {
      try {
        const presence = JSON.parse(decoder.decode(frame.payload));
        const peer = this.peers.get(frame.origin);
        if (peer && presence && typeof presence === 'object' && !Array.isArray(presence) && typeof presence.microphone === 'boolean' && typeof presence.camera === 'boolean' &&
          (peer.presenceSequence === undefined || ((frame.sequence - peer.presenceSequence) >>> 0) > 0 && ((frame.sequence - peer.presenceSequence) >>> 0) < 0x80000000)) {
          peer.presenceSequence = frame.sequence;
          peer.microphone = Boolean(presence.microphone); peer.camera = Boolean(presence.camera);
          if (!peer.capabilities) {
          peer.vp8 = presence.vp8 === true;
          // Advertising this bounded shape also confirms that the forwarding
          // parser understands the distinct compressed-audio packet kind.
          peer.audio = presence.audio?.wire === 1 && presence.audio.pcm === true ? {
            pcm: true, opus: {
              encode: [16000, 48000].filter(rate => Array.isArray(presence.audio.opus?.encode) && presence.audio.opus.encode.includes(rate)),
              decode: [16000, 48000].filter(rate => Array.isArray(presence.audio.opus?.decode) && presence.audio.opus.decode.includes(rate)),
            },
          } : undefined;
          }
          peer.lastSeen = Date.now();
          this.media?.setRemotePresence(frame.origin, presence, frame.timestamp);
          this.chooseVideoCodec(); this.chooseAudioCodec(); this.emitPeers();
        }
      } catch { /* Membership comes from signaling, never from gossip payloads. */ }
    } else {
      if (isAudioKind(frame.kind)) this.stats.receivedAudio++;
      else this.stats.receivedVideo++;
      this.media?.receive(frame);
    }
  }

  publishPresence() {
    if (!this.media) return;
    this.publish({ kind: KIND.PRESENCE, timestamp: Math.round(performance.now() * 1000), payload: encoder.encode(JSON.stringify({ microphone: this.media.microphone, camera: this.media.camera, vp8: this.media.capabilities.vp8,
      audio: { wire: 1, ...this.media.capabilities.audio } })) });
  }

  chooseVideoCodec() {
    const allSupport = this.peers.size > 0 && [...this.peers.values()].every(peer => peer.vp8 === true);
    this.media?.setVideoCodec(allSupport ? 'vp8' : 'jpeg');
  }

  chooseAudioCodec() {
    const listeners = [...this.peers.values()];
    const capabilities = this.peers.size && listeners.every(peer => peer.audio?.pcm === true) ? this.media?.capabilities.audio : null;
    this.media?.setAudioCodec(selectAudioCodec(capabilities, listeners.map(peer => peer.audio)));
  }

  setMicrophone(enabled) { this.media?.setMicrophone(enabled); this.publishPresence(); }
  setCamera(enabled) { this.media?.setCamera(enabled); this.publishPresence(); }
  resumeAudio() { return this.media?.resumeAudio(); }

  setPeerMuted(peerId, muted) {
    if (!this.peers.has(peerId) || !this.media) return false;
    this.media.setPeerMuted(peerId, Boolean(muted)); this.emitPeers(); return true;
  }

  isPeerMuted(peerId) { return this.media?.isPeerMuted?.(peerId) === true; }

  emitPeers() {
    const peers = [...this.peers.values()].map(peer => ({ ...peer, muted: this.isPeerMuted(peer.id), neighbor: this.neighbors.has(peer.id), connected: this.links.get(peer.id)?.channel?.readyState === 'open' || Boolean(peer.lastSeen && Date.now() - peer.lastSeen < 7000) }));
    this.emit('peers', peers);
  }

  emitStats() {
    Object.assign(this.stats, this.media?.stats || {}, { neighbors: this.neighbors.size, channels: [...this.links.values()].filter(link => link.channel?.readyState === 'open').length, participants: this.peers.size + (this.id ? 1 : 0), epoch: this.epoch, reassemblyBytes: this.assembler.bytes, seenPackets: this.seen.entries.size, audioSuspended: Boolean(this.media?.audioContext && this.media.audioContext.state === 'suspended') });
    this.emit('stats', { ...this.stats });
  }

  async leave() {
    this.wantConnected = false;
    this.session++;
    this.configAbort?.abort(); this.configAbort = null;
    clearTimeout(this.reconnectTimer); clearTimeout(this.joinTimeout); clearInterval(this.statsTimer); clearInterval(this.presenceTimer);
    this.reconnectTimer = null; this.joinTimeout = null; this.statsTimer = null; this.presenceTimer = null;
    if (this.initialJoin) { const pending = this.initialJoin; this.initialJoin = null; pending.reject(new DOMException('Joining the room was canceled', 'AbortError')); }
    if (this.socket) { this.sendSignal({ type: 'leave' }); this.socket.onclose = null; this.socket.close(); this.socket = null; }
    for (const id of [...this.links.keys()]) this.closeLink(id);
    await this.media?.stop();
    this.media = null;
    this.id = null;
    this.peers.clear(); this.neighbors.clear(); this.seen.clear(); this.assembler.clear(); this.repairTimes.clear(); this.repairFailures.clear(); this.linkGenerations.clear(); this.renderTimes.clear(); this.transportPrevious.clear();
    this.joinCapabilities = false; this.lastCapabilitiesSent = null; this.lastConnectionCheck = null; this.repairGraceUntil = 0;
    this.sendQuality = { videoDropped: 0, audioDropped: 0 }; this.qualitySample = null;
    this.setState('idle', 'Call ended'); this.emitPeers(); this.emitStats();
  }
}
