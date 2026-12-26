import { roomName } from './rooms.js';
import { MediaRuntime } from './media.js';
import { KIND, MAX_TTL, SeenPackets, FrameAssembler, GossipPacketEncoder, fragmentMessages, parsePacket, packetFromMessage, isPeerId, isAudioKind } from './packet.js';
import { GossipSender } from './gossip-sender.js';
import { KingGossipController } from './kingrt/runtime.js';
import { computeTtl } from './kingrt/gossip.js';
import { createKingGossipSecurity } from './security/gossip.js';
import { mediaKind } from './media-kinds.js';
import { iibinDiagnostics } from './kingrt/iibin-wasm.js';
import { peerIceServers, isRelayCandidate, peerDescription } from '../shared/ice.js';

const decoder = new TextDecoder();
const encoder = new TextEncoder();
export const RUNTIME_VERSION = 'kingrt-php-wlvc-iibin-v1';
const rtcError = error => {
  const message = String(error?.message || '').split(/[\r\n]/, 1)[0].slice(0, 240);
  return { reason: error?.name || 'RTCError', message: /(?:^|\s)(?:v=0|a=|m=)|candidate:/i.test(message) ? 'RTC operation failed; signaling text omitted' : message };
};
const candidateType = candidate => {
  const value = candidate?.type || /(?:^|\s)typ\s+(host|srflx|prflx|relay)(?:\s|$)/.exec(candidate?.candidate || '')?.[1];
  return ['host', 'srflx', 'prflx', 'relay'].includes(value) ? value : 'unknown';
};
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
    this.packetEncoder = new GossipPacketEncoder();
    this.sequences = { audio: 0, video: 0, presence: 0, control: 0, chat: 0 };
    this.stats = { receivedAudio: 0, receivedVideo: 0, forwarded: 0, sentBytes: 0, receivedBytes: 0, dropped: 0, neighbors: 0, channels: 0, participants: 0, decodedAudio: 0, decodedVideo: 0 };
    this.repairTimes = new Map();
    this.repairFailures = new Map();
    this.linkGenerations = new Map();
    this.renderTimes = new Map();
    this.transportPrevious = new Map();
    this.latestTransportStats = null;
    this.diagnosticHistory = [];
    this.diagnosticTimes = new Map();
    this.diagnosticCounts = {};
    this.session = 0;
    this.connectivity = 'idle';
    this.noPeerSince = null;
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
      at: Date.now(), runtimeVersion: this.runtimeVersion, state: this.state, connectivity: this.connectivity, id: this.id, epoch: this.epoch,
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
        sendQueue: record.sender?.diagnostics() ?? null,
        ageMs: Date.now() - record.created })),
      peers: [...this.peers.values()].map(peer => ({ id: peer.id, microphone: peer.microphone, camera: peer.camera,
        muted: this.isPeerMuted(peer.id),
        lastPresenceAt: peer.lastSeen ?? null, lastRenderedAt: this.renderTimes.get(peer.id) ?? null })),
      media: this.media?.diagnostics() ?? null,
      transport: this.latestTransportStats,
      protocol: { data: 'kingrt-iibin', routing: 'KingRT GossipController', head: 'php', connectivity: 'peer-only',
        iibin: iibinDiagnostics(),
        serializedPackets: this.packetEncoder.misses || 0, reusedPacketSerializations: this.packetEncoder.hits || 0 },
      security: this.security?.diagnostics() ?? null,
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

  sampleTransportStats() {
    if (!this.media) return;
    if (this.transportSample) return;
    const token = { session: this.session, media: this.media };
    this.transportSample = token;
    this.getTransportStats().then(sample => {
      if (this.transportSample === token && token.session === this.session && token.media === this.media) this.latestTransportStats = sample;
    }).catch(error => {
      if (this.transportSample === token) this.diagnostic('transport-sample-error', { reason: error.name || 'stats-unavailable' }, 5000);
    }).finally(() => { if (this.transportSample === token) this.transportSample = null; });
  }

  async join({ url = location.href, room = 'friends', name = 'Guest', stream }) {
    const cleanup = this.leave();
    const request = this.session;
    await cleanup;
    if (request !== this.session) throw new DOMException('Joining the room was canceled', 'AbortError');
    if (!stream || typeof stream.getTracks !== 'function') throw new TypeError('A local media stream is required');
    const endpoint = new URL(url, location.href);
    endpoint.protocol = endpoint.protocol === 'https:' || endpoint.protocol === 'wss:' ? 'wss:' : 'ws:';
    endpoint.pathname = '/ws'; endpoint.search = ''; endpoint.hash = '';
    this.url = endpoint.href;
    this.room = roomName(room);
    this.name = name;
    this.wantConnected = true;
    this.session++;
    const session = this.session;
    this.reconnectAttempt = 0;
    this.stats = { receivedAudio: 0, receivedVideo: 0, forwarded: 0, sentBytes: 0, receivedBytes: 0, dropped: 0, neighbors: 0, channels: 0, participants: 0, decodedAudio: 0, decodedVideo: 0 };
    this.sequences = { audio: 0, video: 0, presence: 0, control: 0, chat: 0 };
    this.media = new MediaRuntime({
      onEncoded: frame => this.publish(frame),
      onFrame: (peerId, frame) => {
        if (!this.peers.has(peerId)) { frame.close(); return; }
        this.emit('frame', { peerId, frame });
      },
      onError: message => this.emit('error', { message }),
      onDeviceEnded: kind => {
        if (session !== this.session || !this.wantConnected) return;
        this.publishPresence();
        this.emit('device-ended', { kind });
      },
      onStats: () => this.emitStats(),
      onDiagnostic: (event, detail) => this.diagnostic(event, detail, 5000),
    });
    this.setState('connecting', 'Starting camera and microphone');
    try {
      await this.media.start(stream);
      if (session !== this.session || !this.wantConnected) throw new DOMException('Joining the room was canceled', 'AbortError');
      await this.bootstrapSession(session);
      if (session !== this.session || !this.wantConnected) throw new DOMException('Joining the room was canceled', 'AbortError');
      this.lastConnectionCheck = Date.now(); this.repairGraceUntil = 0;
      this.statsTimer = setInterval(() => {
        this.assembler.prune(); this.seen.prune();
        this.media?.checkCaptureHealth(); this.sampleTransportStats(); this.emitStats(); this.checkConnections();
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
      this.bootstrapSession(session).then(() => {
        if (this.wantConnected && session === this.session) this.connect(session);
      }).catch(error => {
        if (!this.wantConnected || session !== this.session) return;
        const delay = Math.min(10000, 500 * 2 ** Math.min(this.reconnectAttempt++, 5));
        this.diagnostic('session-retry', { reason: error.name || 'head-unavailable', delayMs: delay }, 5000);
        this.reconnectTimer = setTimeout(() => this.connect(session, true), delay);
      });
      return;
    }
    this.setState(this.reconnectAttempt ? 'reconnecting' : 'connecting', 'Connecting to room coordinator');
    const socket = new WebSocket(this.url);
    this.socket = socket;
    socket.onopen = () => {
      if (socket !== this.socket || !this.wantConnected) { socket.close(); return; }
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
      this.peers.clear(); this.neighbors.clear(); this.id = null; this.gossip?.dispose(); this.gossip = null; this.seen.clear(); this.assembler.clear();
      this.security?.updateParticipants([]).catch(() => {});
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
    if (message.type === 'signal' && isRelayCandidate(message.candidate)) return false;
    if (this.socket?.readyState !== WebSocket.OPEN || this.socket.bufferedAmount >= 256 * 1024) return false;
    let outbound = message;
    if (message.type === 'signal') {
      const type = message.description ? message.description.type : 'ice';
      outbound = { type: `call/${type}`, target_user_id: Number(message.to), payload: {
        kind: `webrtc_${type}`, runtime_path: 'gossipmesh', room_id: this.room, link_generation: message.link,
        ...(message.description ? { sdp: peerDescription(message.description) } : { candidate: message.candidate }),
      } };
    } else if (message.type === 'repair') {
      outbound = { type: 'gossip/topology-repair/request', lane: 'ops', payload: {
        kind: 'gossip_topology_repair_request', room_id: this.room, call_id: this.callId, peer_id: this.id,
        lost_peer_id: message.peer, lost_neighbor_peer_id: message.peer, reason: 'link_failed',
      } };
    } else if (message.type === 'leave') outbound = { type: 'room/leave' };
    try { this.socket.send(JSON.stringify(outbound)); return true; }
    catch { this.diagnostic('signaling-send-error', { reason: 'socket-send' }, 5000); return false; }
  }

  async bootstrapSession(session) {
    if (!/^[a-zA-Z0-9_-]{1,80}$/.test(this.room) || !this.name.trim() || this.name.length > 40) throw Error('Use a valid room and participant name');
    const base = new URL(this.url); base.protocol = base.protocol === 'wss:' ? 'https:' : 'http:'; base.search = ''; base.hash = '';
    const controller = new AbortController(); this.configAbort = controller;
    const timer = setTimeout(() => controller.abort(), 10000);
    const request = async (path, options = {}) => {
      const response = await fetch(new URL(path, base), { ...options, signal: controller.signal, cache: 'no-store' });
      const body = await response.json();
      if (!response.ok || body.status && body.status !== 'ok') throw Error(body.error?.message || body.message || body.error || 'KingRT PHP session could not be started');
      if (session !== this.session || !this.wantConnected) throw new DOMException('Joining the room was canceled', 'AbortError');
      return body;
    };
    try {
      const config = await request('/api/config');
      if (config.protocol !== 'kingrt-php-iibin' || config.protectedMediaRequired !== true) throw Error('This call requires the KingRT PHP/IIBIN host');
      this.iceServers = peerIceServers(config.iceServers);
      const resolved = await request(`/api/calls/resolve/${encodeURIComponent(this.room)}`);
      const callId = resolved.result?.call?.id;
      if (typeof callId !== 'string') throw Error('The KingRT PHP head did not resolve this call');
      const boot = await request(`/api/call-access/${encodeURIComponent(callId)}/session`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ guest_name: this.name.trim() }) });
      const result = boot.result, id = String(result?.user?.id || '');
      if (!isPeerId(id) || result?.call?.id !== callId || result.call.room_id !== this.room || typeof result.session?.id !== 'string') throw Error('The KingRT PHP head returned an invalid scoped session');
      this.admittedId = id; this.callId = callId; this.sessionToken = result.session.id;
      const endpoint = new URL(this.url); endpoint.search = new URLSearchParams({ room: this.room, call_id: callId, session: this.sessionToken }); this.url = endpoint.href;
      this.security?.close();
      this.security = createKingGossipSecurity({ onSignal: (_target, signal) => this.publishControl(signal) });
      await this.security.start({ callId, roomId: this.room, userId: Number(id) });
      if (session !== this.session || !this.wantConnected) throw new DOMException('Joining the room was canceled', 'AbortError');
    } finally { clearTimeout(timer); if (this.configAbort === controller) this.configAbort = null; }
  }

  setupGossip() {
    this.gossip?.dispose();
    this.gossip = new KingGossipController(this.room, this.callId);
    this.gossip.setDataLaneConfig({ enabled: true, mode: 'active', publish: true, receive: true, diagnosticsLabel: 'gossip_data_active' });
    this.gossip.setDataTransport({ kind: 'rtc_datachannel', sendData: (target, message, from) => {
      if (from !== this.id) return;
      const accepted = this.sendGossipTo(target, message);
      if (accepted && this.publishing?.origin === message.publisher_id) this.publishing.queued = true;
    } });
    this.gossip.addPeer(this.id);
    this.gossip.onDataMessage(delivery => {
      const packet = packetFromMessage(delivery.message); if (!packet) return;
      const frame = this.assembler.push(packet);
      if (frame) this.consumeFrame(frame);
    });
  }

  handleMessage(message) {
    if (!message || typeof message.type !== 'string') return;
    if (message.type === 'system/welcome') {
      const id = String(message.auth?.user?.id || '');
      if (!isPeerId(id) || id !== this.admittedId || message.call_context?.call_id !== this.callId || message.runtime?.head !== 'php' || message.runtime?.media_relay !== false) throw Error('Unexpected KingRT PHP welcome contract');
      this.id = id; this.epoch = -1; this.reconnectAttempt = 0;
      this.setupGossip();
      this.setState('joined', 'Connected to the KingRT supervised gossip mesh');
      clearTimeout(this.joinTimeout); this.initialJoin?.resolve({ id, room: this.room }); this.initialJoin = null;
    } else if (message.type === 'room/snapshot') this.applyRoster(message);
    else if (message.type === 'call/gossip-topology') this.reconcile(message.payload);
    else if (['call/offer', 'call/answer', 'call/ice'].includes(message.type)) {
      const payload = message.payload || {}, from = String(message.sender?.user_id || '');
      this.receiveSignal({ from, link: payload.link_generation,
        ...(message.type === 'call/ice' ? { candidate: payload.candidate } : { description: payload.sdp }),
      }).catch(error => { if (this.neighbors.has(from)) this.emit('error', { message: `Peer connection: ${error.message}` }); });
    } else if (message.type === 'system/error') {
      const text = message.message || message.error?.message || message.code || 'KingRT PHP control error';
      this.diagnostic('head-error', { reason: message.code || 'control-error' }, 5000);
      if (!['stale_signal', 'not_neighbor'].includes(message.code)) this.emit('error', { message: text });
      if (this.initialJoin && !this.id) { this.initialJoin.reject(new Error(text)); this.initialJoin = null; clearTimeout(this.joinTimeout); }
    }
  }

  applyRoster(message) {
    if (!this.id || message.room_id !== this.room || !Array.isArray(message.participants) || message.participants.length > 10) return;
    const next = new Map();
    for (const member of message.participants) {
      const id = String(member.user?.id || ''); if (!isPeerId(id) || id === this.id) continue;
      next.set(id, { ...this.peers.get(id), id, name: String(member.user.display_name || 'Guest').slice(0, 40) });
      if (!this.gossip.getPeer(id)) this.gossip.addPeer(id);
    }
    for (const id of this.peers.keys()) if (!next.has(id)) {
      this.media?.removePeer(id); this.assembler.removeOrigin(id); this.gossip.removePeer(id); this.closeLink(id);
      for (const record of this.links.values()) record.sender?.removeOrigin(id);
      this.repairTimes.delete(id); this.repairFailures.delete(id); this.renderTimes.delete(id);
    }
    this.peers = next; this.emitPeers();
    this.security?.updateParticipants([Number(this.id), ...[...next.keys()].map(Number)]).then(() => this.publishPresence()).catch(error => this.diagnostic('security-membership', { reason: error.message }, 5000));
  }

  reconcile(message) {
    if (!this.id || !message || message.type !== 'topology_hint' || message.lane !== 'ops' || message.room_id !== this.room || message.call_id !== this.callId || message.peer_id !== this.id) return;
    if (!Number.isSafeInteger(message.topology_epoch) || message.topology_epoch < this.epoch || !Array.isArray(message.neighbors) || message.neighbors.length > 4) return;
    if (!message.neighbors.every(value => value.transport === 'rtc_datachannel' && value.codec === 'iibin' && this.peers.has(value.peer_id) && typeof value.link_generation === 'string' && value.link_generation.length <= 128)) return;
    // The head assigns zero hops to a solo room, including after the last guest leaves.
    const minTtl = this.peers.size === 0 && message.neighbors.length === 0 ? 0 : 1;
    if (!Number.isInteger(message.ttl) || message.ttl < minTtl || message.ttl > MAX_TTL) throw Error('The supervised gossip TTL is missing or invalid');
    this.epoch = message.topology_epoch;
    this.gossipTtl = message.ttl;
    this.neighbors = new Set(message.neighbors.map(value => value.peer_id));
    this.linkGenerations = new Map(message.neighbors.map(value => [value.peer_id, value.link_generation]));
    this.gossip.applyTopologyHint(this.id, message);
    for (const [id, record] of this.links) if (!this.neighbors.has(id) || record.link !== this.linkGenerations.get(id)) this.closeLink(id);
    for (const id of this.neighbors) this.ensureLink(id);
    this.media?.requestKeyFrame(); this.emitPeers();
    this.security?.refresh().catch(() => {});
    this.diagnostic('topology', { epoch: this.epoch, participants: this.peers.size + 1, neighbors: this.neighbors.size, connected: message.connected !== false });
  }

  ensureLink(id) {
    if (this.links.has(id) || !this.neighbors.has(id)) return this.links.get(id);
    const pc = new RTCPeerConnection({ iceServers: peerIceServers(this.iceServers), bundlePolicy: 'max-bundle' });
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
      if (isRelayCandidate(candidate)) { record.ice.gated++; this.diagnostic('candidate-local-gated', { peerId: id, reason: 'relay-disabled', candidateType: type }); return; }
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
      if (record.closed || record.channel || channel.label !== 'king:gossipmesh:data') { channel.close(); return; }
      this.attachChannel(record, channel);
    };
    if (Number(this.id) < Number(id)) {
      this.attachChannel(record, pc.createDataChannel('king:gossipmesh:data', { ordered: false, maxRetransmits: 0 }));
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
    record.sender?.close();
    record.sender = new GossipSender(channel, {
      localId: this.id,
      onSent: (bytes, origin) => { this.stats.sentBytes += bytes; if (origin !== this.id) this.stats.forwarded++; },
      onDrop: ({ kind, reason }) => {
        this.stats.dropped++;
        this.diagnostic('send-drop', { peerId: record.id, reason, kind }, 5000);
      },
    });
    channel.binaryType = 'arraybuffer';
    channel.bufferedAmountLowThreshold = 64 * 1024;
    channel.onbufferedamountlow = () => { if (!record.closed) record.sender?.pump(); };
    channel.onopen = () => {
      if (record.closed) { channel.close(); return; }
      this.diagnostic('channel-open', { peerId: record.id });
      this.repairFailures.delete(record.id);
      this.security?.refresh().catch(() => {}); this.publishPresence(); this.media?.requestKeyFrame(); this.emitPeers(); this.emitStats();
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
      const description = peerDescription(message.description);
      if (!['offer', 'answer'].includes(description.type)) return;
      if (description.type === 'offer') {
        if (Number(id) > Number(this.id)) return;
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
      if (isRelayCandidate(message.candidate)) { await this.applyCandidate(record, message.candidate); return; }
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
    if (isRelayCandidate(candidate)) {
      record.ice.rejected++;
      this.diagnostic('candidate-rejected', { peerId: record.id, reason: 'relay-disabled' });
      return;
    }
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
    record.sender?.close();
    clearTimeout(record.disconnectTimer);
    clearTimeout(record.offerTimer);
    record.pc.onicecandidate = null; record.pc.onconnectionstatechange = null; record.pc.oniceconnectionstatechange = null; record.pc.ondatachannel = null;
    record.pc.onicegatheringstatechange = null; record.pc.onicecandidateerror = null;
    if (record.channel) { record.channel.onopen = null; record.channel.onmessage = null; record.channel.onerror = null; record.channel.onclose = null; record.channel.onbufferedamountlow = null; record.channel.close(); }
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
    this.checkConnectivity();
  }

  checkConnectivity(now = Date.now()) {
    let state;
    if (!this.wantConnected || !this.id) state = 'idle';
    else if (!this.peers.size) state = 'waiting';
    else if ([...this.links.values()].some(record => !record.closed && record.channel?.readyState === 'open')) state = 'connected';
    else {
      this.noPeerSince ??= now;
      state = now - this.noPeerSince >= 45000 ? 'unreachable' : 'connecting';
    }
    if (state !== 'connecting' && state !== 'unreachable') this.noPeerSince = null;
    if (state === this.connectivity) return;
    this.connectivity = state;
    this.diagnostic('connectivity', { state });
    this.emit('connectivity', { state });
  }

  sendGossipTo(id, message) {
    const record = this.links.get(id), channel = record?.channel;
    if (!this.neighbors.has(id) || channel?.readyState !== 'open') return false;
    try {
      const accepted = record.sender?.enqueue(message, this.packetEncoder.encode(message)) === true;
      if (!accepted && this.publishing?.origin === message.publisher_id) this.publishing.rejected = true;
      return accepted;
    } catch { this.stats.dropped++; return false; }
  }

  async publish(frame) {
    if (!this.id || !this.gossip || !this.wantConnected || !this.peers.size) return false;
    const profile = mediaKind(frame.kind);
    if (!profile) return false;
    const group = profile.track === 'security' ? 'control' : profile.track;
    const context = this.session, media = this.media;
    const complete = { width: 0, height: 0, sampleRate: 16000, key: false, timestamp: Math.round(performance.now() * 1000), ...frame,
      origin: this.id, sequence: this.sequences[group]++ >>> 0 };
    const captureRevision = group === 'audio' ? media?.captureRevision : group === 'video' ? media?.videoEncodingRevision : null;
    try {
      const payload = frame.kind === KIND.CONTROL ? complete.payload : await this.security.protect(complete);
      if (!this.wantConnected || context !== this.session || !this.gossip || media !== this.media ||
        group === 'audio' && captureRevision !== media?.captureRevision || group === 'video' && captureRevision !== media?.videoEncodingRevision) return false;
      const publishing = { origin: this.id, rejected: false, queued: false }; this.publishing = publishing;
      try {
        for (const message of fragmentMessages({ ...complete, payload, ttl: this.gossipTtl || computeTtl(this.peers.size + 1) })) this.gossip.publishFrame(this.id, message);
      } finally { this.publishing = null; }
      // A chat draft must survive a link closing while encryption was in flight.
      return !publishing.rejected && (frame.kind !== KIND.CHAT || publishing.queued);
    } catch (error) {
      this.diagnostic('protected-send-wait', { reason: error.message || 'security-not-ready' }, 5000); return false;
    }
  }

  publishControl(signal) {
    return this.publish({ kind: KIND.CONTROL, payload: encoder.encode(JSON.stringify(signal)) });
  }

  receivePacket(from, buffer) {
    this.stats.receivedBytes += buffer.byteLength;
    const packet = parsePacket(buffer);
    if (!packet) { this.diagnostic('packet-rejected', { peerId: from, reason: 'invalid-iibin-envelope' }, 5000); return; }
    if (packet.origin === this.id || !this.peers.has(packet.origin) || !this.neighbors.has(from) || !this.gossip || !this.seen.accept(packet.id)) return;
    // Original controller performs TTL forwarding and duplicate suppression.
    // Forwarders see only the protected envelope, never decrypted media.
    this.gossip.handleData(this.id, packet.message, from);
  }

  async consumeFrame(outer) {
    const context = this.session;
    if (outer.kind === KIND.CONTROL) {
      try {
        if (outer.payload.length > 8192) return;
        const signal = JSON.parse(decoder.decode(outer.payload));
        if (signal.target_user_id === Number(this.id)) await this.security.handleSignal(outer.origin, signal);
      } catch (error) { this.diagnostic('security-signal-rejected', { reason: error.message || 'invalid-key-exchange' }, 5000); }
      return;
    }
    try {
      const frame = await this.security.decrypt(outer);
      if (context !== this.session || !this.wantConnected || !this.peers.has(frame.origin)) return;
      if (frame.kind === KIND.PRESENCE) {
        const presence = JSON.parse(decoder.decode(frame.payload)), peer = this.peers.get(frame.origin);
        if (!presence || typeof presence.microphone !== 'boolean' || typeof presence.camera !== 'boolean') return;
        if (peer.presenceSequence !== undefined && !((frame.sequence - peer.presenceSequence) >>> 0 > 0 && ((frame.sequence - peer.presenceSequence) >>> 0) < 0x80000000)) return;
        peer.presenceSequence = frame.sequence; peer.microphone = presence.microphone; peer.camera = presence.camera; peer.lastSeen = Date.now();
        this.media?.setRemotePresence(frame.origin, presence, frame.timestamp); this.emitPeers();
      } else if (frame.kind === KIND.CHAT) this.emit('chat', { peerId: frame.origin, text: decoder.decode(frame.payload) });
      else { if (isAudioKind(frame.kind)) this.stats.receivedAudio++; else this.stats.receivedVideo++; this.media?.receive(frame); }
    } catch (error) { if (context === this.session && this.wantConnected) this.diagnostic('protected-frame-rejected', { reason: error.message || 'decrypt-failed' }, 5000); }
  }

  publishPresence() {
    if (!this.media) return;
    this.publish({ kind: KIND.PRESENCE, payload: encoder.encode(JSON.stringify({ microphone: this.media.microphone, camera: this.media.camera })) });
  }

  async enableDevice(kind, deviceId) {
    const media = this.media, session = this.session;
    if (!media || !this.wantConnected) throw new DOMException('No active call', 'AbortError');
    const stream = await media.enableDevice(kind, deviceId);
    if (media !== this.media || session !== this.session || !this.wantConnected) {
      throw new DOMException('Device request canceled', 'AbortError');
    }
    this.publishPresence();
    return stream;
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
    this.checkConnectivity();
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
    this.gossip?.dispose(); this.gossip = null; this.security?.close(); this.security = null;
    await this.media?.stop();
    this.media = null;
    this.id = null; this.admittedId = null; this.callId = null; this.sessionToken = null;
    this.gossipTtl = null; this.publishing = null;
    this.packetEncoder.clear();
    this.peers.clear(); this.neighbors.clear(); this.seen.clear(); this.assembler.clear(); this.repairTimes.clear(); this.repairFailures.clear(); this.linkGenerations.clear(); this.renderTimes.clear(); this.transportPrevious.clear();
    this.lastConnectionCheck = null; this.repairGraceUntil = 0;
    this.noPeerSince = null;
    this.transportSample = null; this.latestTransportStats = null;
    this.setState('idle', 'Call ended'); this.emitPeers(); this.emitStats();
  }
}
