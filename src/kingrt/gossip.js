// KingRT upstream 1c438d82: original GossipController, routing and IIBIN codec; MIT LICENSE.

// src/kingrt/source/routing.ts
var MIN_EXPANDER_FANOUT = 3;
var DEFAULT_FANOUT = 4;
var MAX_FANOUT = 5;
var MAX_TTL = 6;
var MIN_TTL = 2;
function computeTtl(activePeerCount) {
  const raw = Math.ceil(Math.log2(activePeerCount + 1));
  return Math.min(MAX_TTL, Math.max(MIN_TTL, raw));
}
function selectNeighbors(allPeerIds, callId, roomId, peerId, fanout) {
  const candidates = allPeerIds.filter((p) => p !== peerId);
  if (candidates.length === 0)
    return [];
  const seed = hashString(`${callId}:${roomId}:${peerId}`);
  const shuffled = [...candidates].sort((a, b) => {
    const ha = hashString(`${seed}:${a}`);
    const hb = hashString(`${seed}:${b}`);
    return ha - hb;
  });
  const boundedFanout = Math.min(MAX_FANOUT, Math.max(MIN_EXPANDER_FANOUT, Math.floor(Number(fanout) || DEFAULT_FANOUT)));
  return shuffled.slice(0, Math.min(boundedFanout, shuffled.length));
}
function hashString(input) {
  let hash = 0;
  for (let i = 0;i < input.length; i += 1) {
    const char = input.charCodeAt(i);
    hash = (hash << 5) - hash + char | 0;
  }
  return hash;
}

// src/kingrt/source/featureFlags.ts
var GOSSIP_DATA_LANE_ENV_KEY = "VITE_VIDEOCHAT_GOSSIP_DATA_LANE";
function normalizeGossipDataLaneMode(value) {
  const normalized = String(value || "").trim().toLowerCase();
  if (normalized === "1" || normalized === "true" || normalized === "active")
    return "active";
  if (normalized === "shadow" || normalized === "observe" || normalized === "diagnostic")
    return "shadow";
  return "off";
}
function resolveGossipDataLaneConfig(env = { VITE_VIDEOCHAT_GOSSIP_DATA_LANE: "active" }) {
  const mode = normalizeGossipDataLaneMode(env[GOSSIP_DATA_LANE_ENV_KEY]);
  return {
    mode,
    enabled: mode !== "off",
    publish: mode === "active",
    receive: mode === "active",
    diagnosticsLabel: mode === "active" ? "gossip_data_active" : mode === "shadow" ? "gossip_data_shadow" : "gossip_data_off"
  };
}
var GOSSIP_DATA_LANE_CONFIG = Object.freeze(resolveGossipDataLaneConfig());

// src/kingrt/source/gossipController.ts
var SEEN_WINDOW_SIZE = 512;
var HEARTBEAT_INTERVAL_MS = 1000;
var DEGRADED_AFTER = 3;
var LOST_AFTER = 6;
var KEYFRAME_REQUEST_COOLDOWN_MS = 1000;
class GossipController {
  roomId;
  callId;
  peers = new Map;
  events = [];
  fanout = DEFAULT_FANOUT;
  dataLaneConfig = GOSSIP_DATA_LANE_CONFIG;
  heartbeatTimers = new Map;
  keyframeCooldowns = new Map;
  dataListeners = [];
  dataTransport = {
    kind: "in_memory_harness",
    sendData: (targetPeerId, msg, fromPeerId) => {
      this.recordTelemetryCounter(fromPeerId, "in_memory_harness_sends");
      this.logEvent(fromPeerId, "in_memory_harness_send", "data", {
        target_peer: targetPeerId,
        transport_kind: "in_memory_harness"
      });
      this.handleData(targetPeerId, msg, fromPeerId);
    }
  };
  constructor(roomId, callId) {
    this.roomId = roomId;
    this.callId = callId;
  }
  setDataTransport(transport) {
    this.dataTransport = transport;
  }
  setDataLaneConfig(config) {
    this.dataLaneConfig = config;
  }
  onDataMessage(listener) {
    this.dataListeners.push(listener);
    return () => {
      this.dataListeners = this.dataListeners.filter((entry) => entry !== listener);
    };
  }
  addPeer(peerId) {
    if (this.peers.has(peerId))
      return;
    this.peers.set(peerId, {
      peer_id: peerId,
      neighbor_set: [],
      seen_window: new Map,
      media_generation: 0,
      carrier_state: "connected",
      missed_heartbeats: 0,
      last_heartbeat_at_ms: Date.now(),
      ops_epoch: 0,
      signal_sequence: 0,
      topology_epoch: 0,
      sent: 0,
      received: 0,
      dropped: 0,
      duplicates: 0,
      telemetry: this.emptyTelemetryCounters()
    });
    this.refreshTopology();
    this.startHeartbeat(peerId);
    this.logEvent(peerId, "receive", "ops", { message: "peer_joined" });
  }
  removePeer(peerId) {
    const timer = this.heartbeatTimers.get(peerId);
    if (timer)
      clearInterval(timer);
    this.heartbeatTimers.delete(peerId);
    this.peers.delete(peerId);
    this.refreshTopology();
    this.logEvent(peerId, "receive", "ops", { message: "peer_left" });
  }
  dispose() {
    for (const timer of this.heartbeatTimers.values()) {
      clearInterval(timer);
    }
    this.heartbeatTimers.clear();
    this.peers.clear();
    this.dataListeners = [];
    this.keyframeCooldowns.clear();
  }
  handleData(receivingPeerId, msg, fromPeerId = "") {
    const peer = this.peers.get(receivingPeerId);
    if (!peer)
      return;
    const frameId = this.frameId(msg);
    const now = Date.now();
    if (peer.seen_window.has(frameId)) {
      peer.duplicates++;
      this.recordTelemetryCounter(receivingPeerId, "duplicates");
      this.logEvent(receivingPeerId, "drop_duplicate", "data", {
        frame_id: frameId,
        publisher_id: msg.publisher_id,
        track_id: msg.track_id,
        frame_sequence: msg.frame_sequence,
        media_generation: msg.media_generation,
        transport_kind: this.dataTransport.kind || "unknown",
        hop_latency_ms: this.hopLatencyMs(msg, now)
      });
      return;
    }
    this.addToSeenWindow(peer, frameId, now);
    if (msg.media_generation > 0 && msg.media_generation < peer.media_generation) {
      peer.dropped++;
      this.recordTelemetryCounter(receivingPeerId, "dropped");
      this.recordTelemetryCounter(receivingPeerId, "stale_generation_drops");
      this.logEvent(receivingPeerId, "drop", "data", {
        frame_id: frameId,
        reason: "stale_generation",
        transport_kind: this.dataTransport.kind || "unknown",
        hop_latency_ms: this.hopLatencyMs(msg, now)
      });
      this.logEvent(receivingPeerId, "stale_generation_drop", "data", {
        frame_id: frameId,
        media_generation: msg.media_generation,
        current_generation: peer.media_generation,
        transport_kind: this.dataTransport.kind || "unknown",
        hop_latency_ms: this.hopLatencyMs(msg, now)
      });
      this.logEvent(receivingPeerId, "drop_stale", "data", {
        frame_id: frameId,
        media_generation: msg.media_generation,
        current_generation: peer.media_generation,
        transport_kind: this.dataTransport.kind || "unknown",
        hop_latency_ms: this.hopLatencyMs(msg, now)
      });
      return;
    }
    if (msg.media_generation > peer.media_generation) {
      peer.media_generation = msg.media_generation;
    }
    peer.received++;
    this.recordTelemetryCounter(receivingPeerId, "received");
    this.logEvent(receivingPeerId, "receive", "data", {
      frame_id: frameId,
      publisher_id: msg.publisher_id,
      track_id: msg.track_id,
      frame_sequence: msg.frame_sequence,
      media_generation: msg.media_generation,
      ttl: msg.ttl,
      forwarded_from: fromPeerId || undefined,
      transport_kind: this.dataTransport.kind || "unknown",
      hop_latency_ms: this.hopLatencyMs(msg, now)
    });
    this.emitDataDelivery(receivingPeerId, fromPeerId, frameId, msg);
    if (msg.ttl > 0) {
      this.forward(receivingPeerId, msg, frameId, fromPeerId);
    }
  }
  publishFrame(fromPeerId, msg) {
    const publisher = this.peers.get(fromPeerId);
    if (!publisher)
      return;
    if (!this.dataLaneConfig.publish) {
      publisher.dropped++;
      this.recordTelemetryCounter(fromPeerId, "dropped");
      this.logEvent(fromPeerId, "drop", "data", {
        reason: "gossip_data_lane_disabled",
        transport_kind: this.dataTransport.kind || "unknown"
      });
      this.logEvent(fromPeerId, "drop_stale", "data", {
        reason: "gossip_data_lane_disabled",
        data_lane_mode: this.dataLaneConfig.mode,
        diagnostics_label: this.dataLaneConfig.diagnosticsLabel
      });
      return;
    }
    const ttl = Number.isFinite(Number(msg.ttl)) ? Number(msg.ttl) : computeTtl(this.peers.size);
    const outbound = {
      ...msg,
      publisher_id: msg.publisher_id || fromPeerId,
      ttl,
      route_id: msg.route_id || `${this.callId}:${fromPeerId}:${Date.now()}:${msg.frame_sequence ?? publisher.sent + 1}`
    };
    const frameId = this.frameId(outbound);
    const now = Date.now();
    const avoidedServerFanout = Math.max(0, this.peers.size - 1);
    publisher.sent++;
    this.recordTelemetryCounter(fromPeerId, "sent");
    this.recordTelemetryCounter(fromPeerId, "server_fanout_avoided", avoidedServerFanout);
    this.addToSeenWindow(publisher, frameId, now);
    this.logEvent(fromPeerId, "server_fanout_avoided", "data", {
      frame_id: frameId,
      transport_kind: this.dataTransport.kind || "unknown",
      fanout: avoidedServerFanout
    });
    this.logEvent(fromPeerId, "send", "data", {
      frame_id: frameId,
      publisher_id: outbound.publisher_id,
      track_id: outbound.track_id,
      frame_sequence: outbound.frame_sequence,
      media_generation: outbound.media_generation,
      ttl: outbound.ttl,
      transport_kind: this.dataTransport.kind || "unknown",
      data_lane_mode: this.dataLaneConfig.mode,
      diagnostics_label: this.dataLaneConfig.diagnosticsLabel,
      server_fanout_avoided: true
    });
    this.forward(fromPeerId, outbound, frameId);
  }
  handleOps(peerId, msg) {
    const peer = this.peers.get(peerId);
    if (!peer)
      return;
    if (msg.type === "topology_hint") {
      this.applyTopologyHint(peerId, msg);
    }
    if (msg.type === "heartbeat" || msg.type === "heartbeat_ack") {
      peer.last_heartbeat_at_ms = Date.now();
      peer.missed_heartbeats = 0;
      if (peer.carrier_state !== "connected") {
        const prev = peer.carrier_state;
        peer.carrier_state = "connected";
        this.logEvent(peerId, "carrier_state_change", "ops", {
          previous_state: prev,
          carrier_state: "connected",
          reason: "heartbeat_received"
        });
      }
    }
    this.logEvent(peerId, "receive", "ops", {
      message_type: msg.type,
      ops_epoch: msg.ops_epoch,
      signal_sequence: msg.signal_sequence,
      carrier_state: peer.carrier_state
    });
  }
  applyTopologyHint(peerId, msg) {
    const peer = this.peers.get(peerId);
    if (!peer)
      return false;
    if (msg.type !== "topology_hint")
      return false;
    if (msg.room_id !== this.roomId || msg.call_id !== this.callId)
      return false;
    if (msg.peer_id !== peerId)
      return false;
    if (!Number.isFinite(Number(msg.topology_epoch)))
      return false;
    if (Number(msg.topology_epoch) < peer.topology_epoch)
      return false;
    if (!Array.isArray(msg.neighbors))
      return false;
    const nextNeighbors = msg.neighbors.map((entry) => String(entry?.peer_id || "").trim()).filter((neighborId, index, all) => {
      if (!neighborId || neighborId === peerId)
        return false;
      if (!this.peers.has(neighborId))
        return false;
      return all.indexOf(neighborId) === index;
    }).slice(0, this.fanout);
    const changed = peer.neighbor_set.join(",") !== nextNeighbors.join(",");
    peer.neighbor_set = nextNeighbors;
    peer.topology_epoch = Number(msg.topology_epoch);
    if (changed) {
      this.logEvent(peerId, "topology_change", "ops", {
        neighbor_count: nextNeighbors.length,
        neighbors: nextNeighbors,
        topology_epoch: peer.topology_epoch,
        reconnect_reason: msg.reconnect_reason
      });
    }
    return true;
  }
  requestKeyframe(peerId, publisherId, trackId) {
    const peer = this.peers.get(peerId);
    if (!peer)
      return false;
    const now = Date.now();
    const cooldownKey = `${peerId}:${publisherId}:${trackId}`;
    const lastRequest = this.keyframeCooldowns.get(cooldownKey) || 0;
    if (now - lastRequest < KEYFRAME_REQUEST_COOLDOWN_MS)
      return false;
    this.keyframeCooldowns.set(cooldownKey, now);
    this.logEvent(peerId, "keyframe_request", "ops", {
      publisher_id: publisherId,
      track_id: trackId
    });
    return true;
  }
  setCarrierState(peerId, carrierState, reason = "carrier_state_update") {
    const peer = this.peers.get(peerId);
    if (!peer)
      return false;
    const nextState = carrierState === "lost" ? "lost" : carrierState === "degraded" ? "degraded" : "connected";
    const previousState = peer.carrier_state;
    peer.carrier_state = nextState;
    if (nextState === "connected") {
      peer.missed_heartbeats = 0;
      peer.last_heartbeat_at_ms = Date.now();
    }
    if (previousState !== nextState) {
      this.logEvent(peerId, "carrier_state_change", "ops", {
        previous_state: previousState,
        carrier_state: nextState,
        reason
      });
    }
    if (nextState === "lost") {
      this.logEvent(peerId, "reconnect_requested", "ops", {
        reconnect_allowed: true,
        carrier_state: "lost",
        reason
      });
    }
    return true;
  }
  updateCarrierStateFromDataChannel(peerId, state, eventType) {
    const peer = this.peers.get(peerId);
    if (!peer)
      return false;
    const previousState = peer.carrier_state;
    if (eventType === "open" && state === "open") {
      peer.carrier_state = "connected";
      peer.missed_heartbeats = 0;
      peer.last_heartbeat_at_ms = Date.now();
      if (previousState !== "connected") {
        this.logEvent(peerId, "carrier_state_change", "ops", {
          previous_state: previousState,
          carrier_state: "connected",
          reason: "rtc_datachannel_open"
        });
      }
      return true;
    }
    peer.carrier_state = "lost";
    if (previousState !== "lost") {
      this.logEvent(peerId, "carrier_state_change", "ops", {
        previous_state: previousState,
        carrier_state: "lost",
        reason: "rtc_datachannel_lost"
      });
    }
    this.logEvent(peerId, "reconnect_requested", "ops", {
      reconnect_allowed: true,
      carrier_state: "lost",
      reason: "rtc_datachannel_lost",
      datachannel_state: state,
      datachannel_event_type: eventType
    });
    return true;
  }
  checkCarrierState(peerId) {
    const peer = this.peers.get(peerId);
    if (!peer)
      return;
    const now = Date.now();
    const elapsed = now - peer.last_heartbeat_at_ms;
    const missed = Math.floor(elapsed / HEARTBEAT_INTERVAL_MS);
    if (missed > LOST_AFTER) {
      if (peer.carrier_state !== "lost") {
        const prev = peer.carrier_state;
        peer.carrier_state = "lost";
        peer.missed_heartbeats = missed;
        this.logEvent(peerId, "carrier_state_change", "ops", {
          previous_state: prev,
          carrier_state: "lost",
          reason: "heartbeat_timeout",
          missed_heartbeats: missed
        });
        this.logEvent(peerId, "reconnect_requested", "ops", {
          reconnect_allowed: true,
          carrier_state: "lost"
        });
      }
    } else if (missed > DEGRADED_AFTER) {
      if (peer.carrier_state === "connected") {
        const prev = peer.carrier_state;
        peer.carrier_state = "degraded";
        peer.missed_heartbeats = missed;
        this.logEvent(peerId, "carrier_state_change", "ops", {
          previous_state: prev,
          carrier_state: "degraded",
          reason: "heartbeat_degraded",
          missed_heartbeats: missed
        });
      }
    }
  }
  getPeer(peerId) {
    return this.peers.get(peerId);
  }
  getEvents() {
    return [...this.events];
  }
  getStats() {
    const stats = {};
    for (const [peerId, peer] of this.peers.entries()) {
      stats[peerId] = {
        sent: peer.sent,
        received: peer.received,
        forwarded: peer.telemetry.forwarded,
        dropped: peer.dropped,
        duplicates: peer.duplicates,
        ttl_exhausted: peer.telemetry.ttl_exhausted,
        late_drops: peer.telemetry.late_drops,
        stale_generation_drops: peer.telemetry.stale_generation_drops,
        server_fanout_avoided: peer.telemetry.server_fanout_avoided,
        peer_outbound_fanout: peer.telemetry.peer_outbound_fanout,
        rtc_datachannel_sends: peer.telemetry.rtc_datachannel_sends,
        in_memory_harness_sends: peer.telemetry.in_memory_harness_sends,
        topology_repairs_requested: peer.telemetry.topology_repairs_requested,
        telemetry: { ...peer.telemetry },
        neighbor_count: peer.neighbor_set.length,
        seen_window_size: peer.seen_window.size,
        media_generation: peer.media_generation,
        carrier_state: peer.carrier_state,
        missed_heartbeats: peer.missed_heartbeats,
        topology_epoch: peer.topology_epoch
      };
    }
    return stats;
  }
  createTelemetrySnapshot(peerId, options = {}) {
    const peer = this.peers.get(peerId);
    if (!peer)
      return null;
    return {
      kind: "gossip_telemetry_snapshot",
      room_id: this.roomId,
      call_id: this.callId,
      peer_id: peerId,
      transport_kind: this.dataTransport.kind || "unknown",
      data_lane_mode: options.dataLaneMode || this.dataLaneConfig.mode,
      diagnostics_label: options.diagnosticsLabel || this.dataLaneConfig.diagnosticsLabel,
      rollout_strategy: options.rolloutStrategy || "sfu_first_explicit",
      neighbor_count: peer.neighbor_set.length,
      topology_epoch: peer.topology_epoch,
      counters: { ...peer.telemetry }
    };
  }
  forward(fromPeerId, msg, frameId, previousHopPeerId = "") {
    const peer = this.peers.get(fromPeerId);
    if (!peer)
      return;
    if (!this.dataLaneConfig.publish)
      return;
    if ((msg.ttl || 0) <= 0) {
      this.recordTelemetryCounter(fromPeerId, "ttl_exhausted");
      this.logEvent(fromPeerId, "ttl_exhausted", "data", {
        frame_id: frameId,
        ttl: Math.max(0, Number(msg.ttl || 0)),
        transport_kind: this.dataTransport.kind || "unknown"
      });
      return;
    }
    const ttl = Math.max(0, (msg.ttl || 0) - 1);
    const neighbors = peer.neighbor_set.filter((n) => n !== previousHopPeerId);
    const fanoutCount = Math.min(this.fanout, neighbors.length);
    this.recordTelemetryCounter(fromPeerId, "peer_outbound_fanout", fanoutCount);
    this.logEvent(fromPeerId, "peer_outbound_fanout", "data", {
      frame_id: frameId,
      fanout: fanoutCount,
      neighbor_count: neighbors.length,
      transport_kind: this.dataTransport.kind || "unknown"
    });
    const forwardedAtMs = Date.now();
    for (let i = 0;i < fanoutCount; i++) {
      const neighborId = neighbors[i];
      if (!neighborId)
        continue;
      this.recordTelemetryCounter(fromPeerId, "forwarded");
      this.logEvent(fromPeerId, "forward", "data", {
        frame_id: frameId,
        fanout: fanoutCount,
        neighbor_count: neighbors.length,
        target_peer: neighborId,
        ttl,
        transport_kind: this.dataTransport.kind || "unknown",
        hop_latency_ms: this.hopLatencyMs(msg, forwardedAtMs)
      });
      this.dataTransport.sendData(neighborId, { ...msg, ttl, last_hop_sent_at_ms: forwardedAtMs }, fromPeerId);
    }
  }
  refreshTopology() {
    const allPeers = Array.from(this.peers.keys());
    for (const peerId of allPeers) {
      const peer = this.peers.get(peerId);
      if (!peer)
        continue;
      const nextNeighbors = selectNeighbors(allPeers, this.callId, this.roomId, peerId, this.fanout);
      const changed = peer.neighbor_set.join(",") !== nextNeighbors.join(",");
      peer.neighbor_set = nextNeighbors;
      if (changed) {
        this.logEvent(peerId, "topology_change", "ops", {
          neighbor_count: nextNeighbors.length,
          neighbors: nextNeighbors
        });
      }
    }
  }
  addToSeenWindow(peer, frameId, now) {
    peer.seen_window.set(frameId, now);
    if (peer.seen_window.size > SEEN_WINDOW_SIZE) {
      const oldest = Array.from(peer.seen_window.entries()).sort((a, b) => a[1] - b[1])[0];
      if (oldest)
        peer.seen_window.delete(oldest[0]);
    }
  }
  startHeartbeat(peerId) {
    const timer = setInterval(() => {
      const peer = this.peers.get(peerId);
      if (!peer)
        return;
      peer.ops_epoch += 1;
      peer.signal_sequence += 1;
      this.logEvent(peerId, "heartbeat", "ops", {
        ops_epoch: peer.ops_epoch,
        signal_sequence: peer.signal_sequence
      });
    }, HEARTBEAT_INTERVAL_MS);
    this.heartbeatTimers.set(peerId, timer);
  }
  frameId(msg) {
    return `${msg.publisher_id}:${msg.track_id}:${msg.media_generation}:${msg.frame_sequence}`;
  }
  emitDataDelivery(receivingPeerId, fromPeerId, frameId, msg) {
    const delivery = {
      receiving_peer_id: receivingPeerId,
      from_peer_id: fromPeerId,
      frame_id: frameId,
      message: msg
    };
    for (const listener of this.dataListeners) {
      try {
        listener(delivery);
      } catch {}
    }
  }
  emptyTelemetryCounters() {
    return {
      sent: 0,
      received: 0,
      forwarded: 0,
      dropped: 0,
      duplicates: 0,
      ttl_exhausted: 0,
      late_drops: 0,
      stale_generation_drops: 0,
      server_fanout_avoided: 0,
      peer_outbound_fanout: 0,
      rtc_datachannel_sends: 0,
      in_memory_harness_sends: 0,
      topology_repairs_requested: 0,
      would_publish_frames: 0
    };
  }
  recordTransportTelemetry(peerId, counter, increment = 1) {
    this.recordTelemetryCounter(peerId, counter, increment);
    if (counter === "rtc_datachannel_sends") {
      this.logEvent(peerId, "rtc_datachannel_send", "data", {
        transport_kind: "rtc_datachannel"
      });
    } else if (counter === "late_drops") {
      this.logEvent(peerId, "late_drop", "data", {
        transport_kind: this.dataTransport.kind || "unknown"
      });
    } else if (counter === "dropped") {
      this.logEvent(peerId, "drop", "data", {
        transport_kind: this.dataTransport.kind || "unknown"
      });
    }
  }
  recordTelemetryCounter(peerId, counter, increment = 1) {
    const peer = this.peers.get(peerId);
    if (!peer)
      return;
    if (typeof peer.telemetry[counter] !== "number")
      return;
    peer.telemetry[counter] += increment;
  }
  hopLatencyMs(msg, now) {
    const sentAt = Number(msg?.last_hop_sent_at_ms || msg?.sender_sent_at_ms || msg?.sent_at_ms || 0);
    if (!Number.isFinite(sentAt) || sentAt <= 0)
      return;
    return Math.max(0, now - sentAt);
  }
  logEvent(peerId, event, lane, extra = {}) {
    this.events.push({
      timestamp: Date.now(),
      peer_id: peerId,
      event,
      lane,
      ...extra
    });
  }
}
// src/kingrt/iibin.js
var MessageType = {};
var MessageType = /* @__PURE__ */ ((MessageType2) => {
  MessageType2[MessageType2["TEXT_MESSAGE"] = 1] = "TEXT_MESSAGE";
  MessageType2[MessageType2["VOICE_MESSAGE"] = 2] = "VOICE_MESSAGE";
  MessageType2[MessageType2["FILE_MESSAGE"] = 3] = "FILE_MESSAGE";
  MessageType2[MessageType2["IMAGE_MESSAGE"] = 4] = "IMAGE_MESSAGE";
  MessageType2[MessageType2["VIDEO_MESSAGE"] = 5] = "VIDEO_MESSAGE";
  MessageType2[MessageType2["USER_JOIN"] = 16] = "USER_JOIN";
  MessageType2[MessageType2["USER_LEAVE"] = 17] = "USER_LEAVE";
  MessageType2[MessageType2["USER_TYPING"] = 18] = "USER_TYPING";
  MessageType2[MessageType2["USER_PRESENCE"] = 19] = "USER_PRESENCE";
  MessageType2[MessageType2["MESSAGE_READ"] = 20] = "MESSAGE_READ";
  MessageType2[MessageType2["MESSAGE_DELIVERED"] = 21] = "MESSAGE_DELIVERED";
  MessageType2[MessageType2["CALL_OFFER"] = 32] = "CALL_OFFER";
  MessageType2[MessageType2["CALL_ANSWER"] = 33] = "CALL_ANSWER";
  MessageType2[MessageType2["CALL_ICE_CANDIDATE"] = 34] = "CALL_ICE_CANDIDATE";
  MessageType2[MessageType2["CALL_HANGUP"] = 35] = "CALL_HANGUP";
  MessageType2[MessageType2["CALL_MUTE"] = 36] = "CALL_MUTE";
  MessageType2[MessageType2["CALL_UNMUTE"] = 37] = "CALL_UNMUTE";
  MessageType2[MessageType2["GROUP_CREATE"] = 48] = "GROUP_CREATE";
  MessageType2[MessageType2["GROUP_JOIN"] = 49] = "GROUP_JOIN";
  MessageType2[MessageType2["GROUP_LEAVE"] = 50] = "GROUP_LEAVE";
  MessageType2[MessageType2["GROUP_UPDATE"] = 51] = "GROUP_UPDATE";
  MessageType2[MessageType2["PING"] = 240] = "PING";
  MessageType2[MessageType2["PONG"] = 241] = "PONG";
  MessageType2[MessageType2["METRICS"] = 242] = "METRICS";
  MessageType2[MessageType2["ERROR"] = 255] = "ERROR";
  return MessageType2;
})(MessageType);
var DataType = {};
DataType = /* @__PURE__ */ ((DataType2) => {
  DataType2[DataType2["NULL"] = 0] = "NULL";
  DataType2[DataType2["BOOLEAN"] = 1] = "BOOLEAN";
  DataType2[DataType2["INT8"] = 2] = "INT8";
  DataType2[DataType2["INT16"] = 3] = "INT16";
  DataType2[DataType2["INT32"] = 4] = "INT32";
  DataType2[DataType2["INT64"] = 5] = "INT64";
  DataType2[DataType2["FLOAT32"] = 6] = "FLOAT32";
  DataType2[DataType2["FLOAT64"] = 7] = "FLOAT64";
  DataType2[DataType2["STRING"] = 8] = "STRING";
  DataType2[DataType2["BINARY"] = 9] = "BINARY";
  DataType2[DataType2["ARRAY"] = 10] = "ARRAY";
  DataType2[DataType2["OBJECT"] = 11] = "OBJECT";
  DataType2[DataType2["TIMESTAMP"] = 12] = "TIMESTAMP";
  return DataType2;
})(DataType);
var IIBINEncoder = class {
  constructor(initialSize = 1024) {
    this.buffer = new ArrayBuffer(initialSize);
    this.view = new DataView(this.buffer);
    this.position = 0;
    this.textEncoder = new TextEncoder;
  }
  ensureCapacity(additionalBytes) {
    if (this.position + additionalBytes > this.buffer.byteLength) {
      const newSize = Math.max(this.buffer.byteLength * 2, this.position + additionalBytes);
      const newBuffer = new ArrayBuffer(newSize);
      new Uint8Array(newBuffer).set(new Uint8Array(this.buffer));
      this.buffer = newBuffer;
      this.view = new DataView(this.buffer);
    }
  }
  writeUInt8(value) {
    this.ensureCapacity(1);
    this.view.setUint8(this.position, value);
    this.position += 1;
  }
  writeUInt16(value) {
    this.ensureCapacity(2);
    this.view.setUint16(this.position, value, true);
    this.position += 2;
  }
  writeUInt32(value) {
    this.ensureCapacity(4);
    this.view.setUint32(this.position, value, true);
    this.position += 4;
  }
  writeFloat64(value) {
    this.ensureCapacity(8);
    this.view.setFloat64(this.position, value, true);
    this.position += 8;
  }
  writeString(value) {
    const encoded = this.textEncoder.encode(value);
    this.writeUInt32(encoded.length);
    this.ensureCapacity(encoded.length);
    new Uint8Array(this.buffer, this.position).set(encoded);
    this.position += encoded.length;
  }
  writeBinary(value) {
    this.writeUInt32(value.length);
    this.ensureCapacity(value.length);
    new Uint8Array(this.buffer, this.position).set(value);
    this.position += value.length;
  }
  writeValue(value) {
    if (value === null || value === undefined) {
      this.writeUInt8(0);
    } else if (typeof value === "boolean") {
      this.writeUInt8(1);
      this.writeUInt8(value ? 1 : 0);
    } else if (typeof value === "number") {
      if (Number.isInteger(value)) {
        if (value >= -128 && value <= 127) {
          this.writeUInt8(2);
          this.writeUInt8(value & 255);
        } else if (value >= -32768 && value <= 32767) {
          this.writeUInt8(3);
          this.writeUInt16(value & 65535);
        } else if (value >= -2147483648 && value <= 2147483647) {
          this.writeUInt8(4);
          this.writeUInt32(value >>> 0);
        } else {
          this.writeUInt8(5);
          this.writeFloat64(value);
        }
      } else {
        this.writeUInt8(7);
        this.writeFloat64(value);
      }
    } else if (typeof value === "string") {
      this.writeUInt8(8);
      this.writeString(value);
    } else if (value instanceof Uint8Array) {
      this.writeUInt8(9);
      this.writeBinary(value);
    } else if (value instanceof Date) {
      this.writeUInt8(12);
      this.writeFloat64(value.getTime());
    } else if (Array.isArray(value)) {
      this.writeUInt8(10);
      this.writeUInt32(value.length);
      for (const item of value) {
        this.writeValue(item);
      }
    } else if (typeof value === "object") {
      this.writeUInt8(11);
      const keys = Object.keys(value);
      this.writeUInt32(keys.length);
      for (const key of keys) {
        this.writeString(key);
        this.writeValue(value[key]);
      }
    } else {
      throw new Error(`Unsupported value type: ${typeof value}`);
    }
  }
  encode(message) {
    this.position = 0;
    this.writeUInt8(73);
    this.writeUInt8(73);
    this.writeUInt8(66);
    this.writeUInt8(1);
    this.writeUInt8(message.type);
    if (message.id) {
      this.writeUInt8(1);
      this.writeString(message.id);
    } else {
      this.writeUInt8(0);
    }
    this.writeFloat64(message.timestamp || Date.now());
    this.writeValue(message.data);
    if (message.metadata) {
      this.writeUInt8(1);
      this.writeValue(message.metadata);
    } else {
      this.writeUInt8(0);
    }
    return this.buffer.slice(0, this.position);
  }
};
var IIBINDecoder = class {
  constructor(buffer) {
    this.view = new DataView(buffer);
    this.position = 0;
    this.textDecoder = new TextDecoder;
  }
  readUInt8() {
    const value = this.view.getUint8(this.position);
    this.position += 1;
    return value;
  }
  readUInt16() {
    const value = this.view.getUint16(this.position, true);
    this.position += 2;
    return value;
  }
  readUInt32() {
    const value = this.view.getUint32(this.position, true);
    this.position += 4;
    return value;
  }
  readFloat64() {
    const value = this.view.getFloat64(this.position, true);
    this.position += 8;
    return value;
  }
  readString() {
    const length = this.readUInt32();
    const bytes = new Uint8Array(this.view.buffer, this.position, length);
    this.position += length;
    return this.textDecoder.decode(bytes);
  }
  readBinary() {
    const length = this.readUInt32();
    const bytes = new Uint8Array(this.view.buffer, this.position, length);
    this.position += length;
    return bytes;
  }
  readValue() {
    const type = this.readUInt8();
    switch (type) {
      case 0:
        return null;
      case 1:
        return this.readUInt8() === 1;
      case 2:
        const int8 = this.readUInt8();
        return int8 > 127 ? int8 - 256 : int8;
      case 3:
        const int16 = this.readUInt16();
        return int16 > 32767 ? int16 - 65536 : int16;
      case 4:
        const int32 = this.readUInt32();
        return int32 > 2147483647 ? int32 - 4294967296 : int32;
      case 5:
      case 7:
        return this.readFloat64();
      case 8:
        return this.readString();
      case 9:
        return this.readBinary();
      case 12:
        return new Date(this.readFloat64());
      case 10:
        const arrayLength = this.readUInt32();
        const array = [];
        for (let i = 0;i < arrayLength; i++) {
          array.push(this.readValue());
        }
        return array;
      case 11:
        const objectLength = this.readUInt32();
        const object = {};
        for (let i = 0;i < objectLength; i++) {
          const key = this.readString();
          const value = this.readValue();
          object[key] = value;
        }
        return object;
      default:
        throw new Error(`Unknown data type: ${type}`);
    }
  }
  decode() {
    const i1 = this.readUInt8();
    const i2 = this.readUInt8();
    const b = this.readUInt8();
    const version = this.readUInt8();
    if (i1 !== 73 || i2 !== 73 || b !== 66) {
      throw new Error("Invalid IIBIN header");
    }
    if (version !== 1) {
      throw new Error(`Unsupported IIBIN version: ${version}`);
    }
    const type = this.readUInt8();
    const hasId = this.readUInt8() === 1;
    const id = hasId ? this.readString() : undefined;
    const timestamp = this.readFloat64();
    const data = this.readValue();
    const hasMetadata = this.readUInt8() === 1;
    const metadata = hasMetadata ? this.readValue() : undefined;
    return {
      type,
      id,
      timestamp,
      data,
      metadata
    };
  }
};
var _IIBinProtocol = class _IIBinProtocol2 {
  constructor() {
    this.messageIdCounter = 0n;
  }
  serialize(messageType, payload, flags = 0) {
    const payloadBytes = this.serializePayload(messageType, payload);
    const totalSize = _IIBinProtocol2.HEADER_SIZE + payloadBytes.length;
    const buffer = new ArrayBuffer(totalSize);
    const view = new DataView(buffer);
    const uint8View = new Uint8Array(buffer);
    let offset = 0;
    view.setUint8(offset++, _IIBinProtocol2.VERSION);
    view.setUint8(offset++, messageType);
    view.setUint8(offset++, flags);
    view.setUint8(offset++, 0);
    view.setUint32(offset, payloadBytes.length, true);
    offset += 4;
    view.setBigUint64(offset, BigInt(Date.now() * 1000), true);
    offset += 8;
    view.setBigUint64(offset, ++this.messageIdCounter, true);
    offset += 8;
    uint8View.set(payloadBytes, offset);
    return uint8View;
  }
  deserialize(data) {
    if (data.length < _IIBinProtocol2.HEADER_SIZE) {
      throw new Error("Invalid message: too short");
    }
    const view = new DataView(data.buffer, data.byteOffset);
    let offset = 0;
    const header = {
      version: view.getUint8(offset++),
      messageType: view.getUint8(offset++),
      flags: view.getUint8(offset++),
      reserved: view.getUint8(offset++),
      payloadLength: view.getUint32(offset, true),
      timestamp: view.getBigUint64(offset + 4, true),
      messageId: view.getBigUint64(offset + 12, true)
    };
    offset += 16;
    if (header.version !== _IIBinProtocol2.VERSION) {
      throw new Error(`Unsupported protocol version: ${header.version}`);
    }
    if (data.length !== _IIBinProtocol2.HEADER_SIZE + header.payloadLength) {
      throw new Error("Invalid message: length mismatch");
    }
    const payload = data.slice(offset, offset + header.payloadLength);
    return { header, payload };
  }
  serializePayload(messageType, payload) {
    switch (messageType) {
      case 1:
      case 2:
        return new Uint8Array(0);
      case 16:
        return this.serializeTextMessage(payload);
      case 17:
        return this.serializeMediaMessage(payload);
      case 35:
        return this.serializeUserStatus(payload);
      case 48:
        return this.serializeBotMessage(payload);
      case 65:
        return this.serializeStressTestData(payload);
      case 68:
        return this.serializeBenchmarkResult(payload);
      default:
        return new TextEncoder().encode(JSON.stringify(payload));
    }
  }
  deserializePayload(messageType, payload) {
    switch (messageType) {
      case 1:
      case 2:
        return null;
      case 16:
        return this.deserializeTextMessage(payload);
      case 17:
        return this.deserializeMediaMessage(payload);
      case 35:
        return this.deserializeUserStatus(payload);
      case 48:
        return this.deserializeBotMessage(payload);
      case 65:
        return this.deserializeStressTestData(payload);
      case 68:
        return this.deserializeBenchmarkResult(payload);
      default:
        return JSON.parse(new TextDecoder().decode(payload));
    }
  }
  serializeTextMessage(msg) {
    const encoder = new TextEncoder;
    const userIdBytes = encoder.encode(msg.userId);
    const roomIdBytes = encoder.encode(msg.roomId);
    const contentBytes = encoder.encode(msg.content);
    const messageIdBytes = encoder.encode(msg.messageId);
    const totalSize = 4 + userIdBytes.length + 4 + roomIdBytes.length + 4 + contentBytes.length + 8 + 4 + messageIdBytes.length;
    const buffer = new ArrayBuffer(totalSize);
    const view = new DataView(buffer);
    const uint8View = new Uint8Array(buffer);
    let offset = 0;
    view.setUint32(offset, userIdBytes.length, true);
    offset += 4;
    uint8View.set(userIdBytes, offset);
    offset += userIdBytes.length;
    view.setUint32(offset, roomIdBytes.length, true);
    offset += 4;
    uint8View.set(roomIdBytes, offset);
    offset += roomIdBytes.length;
    view.setUint32(offset, contentBytes.length, true);
    offset += 4;
    uint8View.set(contentBytes, offset);
    offset += contentBytes.length;
    view.setBigUint64(offset, BigInt(msg.timestamp), true);
    offset += 8;
    view.setUint32(offset, messageIdBytes.length, true);
    offset += 4;
    uint8View.set(messageIdBytes, offset);
    return uint8View;
  }
  deserializeTextMessage(payload) {
    const view = new DataView(payload.buffer, payload.byteOffset);
    const decoder = new TextDecoder;
    let offset = 0;
    const userIdLength = view.getUint32(offset, true);
    offset += 4;
    const userId = decoder.decode(payload.slice(offset, offset + userIdLength));
    offset += userIdLength;
    const roomIdLength = view.getUint32(offset, true);
    offset += 4;
    const roomId = decoder.decode(payload.slice(offset, offset + roomIdLength));
    offset += roomIdLength;
    const contentLength = view.getUint32(offset, true);
    offset += 4;
    const content = decoder.decode(payload.slice(offset, offset + contentLength));
    offset += contentLength;
    const timestamp = Number(view.getBigUint64(offset, true));
    offset += 8;
    const messageIdLength = view.getUint32(offset, true);
    offset += 4;
    const messageId = decoder.decode(payload.slice(offset, offset + messageIdLength));
    return { userId, roomId, content, timestamp, messageId };
  }
  serializeMediaMessage(msg) {
    const encoder = new TextEncoder;
    const userIdBytes = encoder.encode(msg.userId);
    const roomIdBytes = encoder.encode(msg.roomId);
    const mediaTypeBytes = encoder.encode(msg.mediaType);
    const fileNameBytes = encoder.encode(msg.fileName || "");
    const mimeTypeBytes = encoder.encode(msg.mimeType);
    const messageIdBytes = encoder.encode(msg.messageId);
    const totalSize = 4 + userIdBytes.length + 4 + roomIdBytes.length + 4 + mediaTypeBytes.length + 4 + msg.mediaData.length + 4 + fileNameBytes.length + 4 + mimeTypeBytes.length + 8 + 4 + messageIdBytes.length;
    const buffer = new ArrayBuffer(totalSize);
    const view = new DataView(buffer);
    const uint8View = new Uint8Array(buffer);
    let offset = 0;
    view.setUint32(offset, userIdBytes.length, true);
    offset += 4;
    uint8View.set(userIdBytes, offset);
    offset += userIdBytes.length;
    view.setUint32(offset, roomIdBytes.length, true);
    offset += 4;
    uint8View.set(roomIdBytes, offset);
    offset += roomIdBytes.length;
    view.setUint32(offset, mediaTypeBytes.length, true);
    offset += 4;
    uint8View.set(mediaTypeBytes, offset);
    offset += mediaTypeBytes.length;
    view.setUint32(offset, msg.mediaData.length, true);
    offset += 4;
    uint8View.set(msg.mediaData, offset);
    offset += msg.mediaData.length;
    view.setUint32(offset, fileNameBytes.length, true);
    offset += 4;
    uint8View.set(fileNameBytes, offset);
    offset += fileNameBytes.length;
    view.setUint32(offset, mimeTypeBytes.length, true);
    offset += 4;
    uint8View.set(mimeTypeBytes, offset);
    offset += mimeTypeBytes.length;
    view.setBigUint64(offset, BigInt(msg.timestamp), true);
    offset += 8;
    view.setUint32(offset, messageIdBytes.length, true);
    offset += 4;
    uint8View.set(messageIdBytes, offset);
    return uint8View;
  }
  deserializeMediaMessage(payload) {
    const view = new DataView(payload.buffer, payload.byteOffset);
    const decoder = new TextDecoder;
    let offset = 0;
    const userIdLength = view.getUint32(offset, true);
    offset += 4;
    const userId = decoder.decode(payload.slice(offset, offset + userIdLength));
    offset += userIdLength;
    const roomIdLength = view.getUint32(offset, true);
    offset += 4;
    const roomId = decoder.decode(payload.slice(offset, offset + roomIdLength));
    offset += roomIdLength;
    const mediaTypeLength = view.getUint32(offset, true);
    offset += 4;
    const mediaType = decoder.decode(payload.slice(offset, offset + mediaTypeLength));
    offset += mediaTypeLength;
    const mediaDataLength = view.getUint32(offset, true);
    offset += 4;
    const mediaData = payload.slice(offset, offset + mediaDataLength);
    offset += mediaDataLength;
    const fileNameLength = view.getUint32(offset, true);
    offset += 4;
    const fileName = decoder.decode(payload.slice(offset, offset + fileNameLength)) || undefined;
    offset += fileNameLength;
    const mimeTypeLength = view.getUint32(offset, true);
    offset += 4;
    const mimeType = decoder.decode(payload.slice(offset, offset + mimeTypeLength));
    offset += mimeTypeLength;
    const timestamp = Number(view.getBigUint64(offset, true));
    offset += 8;
    const messageIdLength = view.getUint32(offset, true);
    offset += 4;
    const messageId = decoder.decode(payload.slice(offset, offset + messageIdLength));
    return { userId, roomId, mediaType, mediaData, fileName, mimeType, timestamp, messageId };
  }
  serializeUserStatus(status) {
    const encoder = new TextEncoder;
    const userIdBytes = encoder.encode(status.userId);
    const statusBytes = encoder.encode(status.status);
    const customStatusBytes = encoder.encode(status.customStatus || "");
    const totalSize = 4 + userIdBytes.length + 4 + statusBytes.length + 8 + 4 + customStatusBytes.length;
    const buffer = new ArrayBuffer(totalSize);
    const view = new DataView(buffer);
    const uint8View = new Uint8Array(buffer);
    let offset = 0;
    view.setUint32(offset, userIdBytes.length, true);
    offset += 4;
    uint8View.set(userIdBytes, offset);
    offset += userIdBytes.length;
    view.setUint32(offset, statusBytes.length, true);
    offset += 4;
    uint8View.set(statusBytes, offset);
    offset += statusBytes.length;
    view.setBigUint64(offset, BigInt(status.lastSeen), true);
    offset += 8;
    view.setUint32(offset, customStatusBytes.length, true);
    offset += 4;
    uint8View.set(customStatusBytes, offset);
    return uint8View;
  }
  deserializeUserStatus(payload) {
    const view = new DataView(payload.buffer, payload.byteOffset);
    const decoder = new TextDecoder;
    let offset = 0;
    const userIdLength = view.getUint32(offset, true);
    offset += 4;
    const userId = decoder.decode(payload.slice(offset, offset + userIdLength));
    offset += userIdLength;
    const statusLength = view.getUint32(offset, true);
    offset += 4;
    const status = decoder.decode(payload.slice(offset, offset + statusLength));
    offset += statusLength;
    const lastSeen = Number(view.getBigUint64(offset, true));
    offset += 8;
    const customStatusLength = view.getUint32(offset, true);
    offset += 4;
    const customStatus = decoder.decode(payload.slice(offset, offset + customStatusLength)) || undefined;
    return { userId, status, lastSeen, customStatus };
  }
  serializeBotMessage(msg) {
    return new TextEncoder().encode(JSON.stringify(msg));
  }
  deserializeBotMessage(payload) {
    return JSON.parse(new TextDecoder().decode(payload));
  }
  serializeStressTestData(data) {
    const encoder = new TextEncoder;
    const testIdBytes = encoder.encode(data.testId);
    const totalSize = 4 + testIdBytes.length + 8 + 4 + data.payload.length + 8 + 8;
    const buffer = new ArrayBuffer(totalSize);
    const view = new DataView(buffer);
    const uint8View = new Uint8Array(buffer);
    let offset = 0;
    view.setUint32(offset, testIdBytes.length, true);
    offset += 4;
    uint8View.set(testIdBytes, offset);
    offset += testIdBytes.length;
    view.setBigUint64(offset, BigInt(data.sequenceNumber), true);
    offset += 8;
    view.setUint32(offset, data.payload.length, true);
    offset += 4;
    uint8View.set(data.payload, offset);
    offset += data.payload.length;
    view.setBigUint64(offset, BigInt(data.timestamp), true);
    offset += 8;
    view.setBigUint64(offset, BigInt(data.expectedResponseTime), true);
    return uint8View;
  }
  deserializeStressTestData(payload) {
    const view = new DataView(payload.buffer, payload.byteOffset);
    const decoder = new TextDecoder;
    let offset = 0;
    const testIdLength = view.getUint32(offset, true);
    offset += 4;
    const testId = decoder.decode(payload.slice(offset, offset + testIdLength));
    offset += testIdLength;
    const sequenceNumber = Number(view.getBigUint64(offset, true));
    offset += 8;
    const payloadLength = view.getUint32(offset, true);
    offset += 4;
    const testPayload = payload.slice(offset, offset + payloadLength);
    offset += payloadLength;
    const timestamp = Number(view.getBigUint64(offset, true));
    offset += 8;
    const expectedResponseTime = Number(view.getBigUint64(offset, true));
    return { testId, sequenceNumber, payload: testPayload, timestamp, expectedResponseTime };
  }
  serializeBenchmarkResult(result) {
    return new TextEncoder().encode(JSON.stringify(result));
  }
  deserializeBenchmarkResult(payload) {
    return JSON.parse(new TextDecoder().decode(payload));
  }
};
_IIBinProtocol.HEADER_SIZE = 24;
_IIBinProtocol.VERSION = 1;

// src/kingrt/source/iibinCodec.ts
var GOSSIP_IIBIN_ENVELOPE_CONTRACT = "king-video-chat-gossipmesh-iibin-media-envelope";
var GOSSIP_IIBIN_CODEC_ID = "iibin";
var GOSSIP_NATIVE_OBJECT_STORE_CONTRACT = "king-object-store-gossipmesh-control-plane";
var GOSSIP_NATIVE_TRANSPORT_STACK = Object.freeze([
  "rtc_datachannel",
  "king_lsquic_http3",
  "king_websocket_binary"
]);

class GossipIibinCodec {
  codecId = GOSSIP_IIBIN_CODEC_ID;
  encode(msg) {
    return new IIBINEncoder().encode({
      type: MessageType.VIDEO_MESSAGE,
      id: String(msg?.frame_id || msg?.frameId || msg?.route_id || ""),
      timestamp: Number(msg?.timestamp || Date.now()),
      data: msg,
      metadata: {
        contract: GOSSIP_IIBIN_ENVELOPE_CONTRACT,
        codec_id: GOSSIP_IIBIN_CODEC_ID,
        native_object_store_contract: GOSSIP_NATIVE_OBJECT_STORE_CONTRACT,
        transport_stack: GOSSIP_NATIVE_TRANSPORT_STACK
      }
    });
  }
  decode(data) {
    const decoded = new IIBINDecoder(data).decode();
    if (decoded?.metadata?.contract !== GOSSIP_IIBIN_ENVELOPE_CONTRACT) {
      throw new Error("gossip_iibin_contract_mismatch");
    }
    if (decoded?.metadata?.codec_id !== GOSSIP_IIBIN_CODEC_ID) {
      throw new Error("gossip_iibin_codec_mismatch");
    }
    return decoded.data;
  }
}
var GOSSIP_IIBIN_CODEC = new GossipIibinCodec;
export {
  computeTtl,
  GossipIibinCodec,
  GossipController,
  GOSSIP_IIBIN_ENVELOPE_CONTRACT,
  GOSSIP_IIBIN_CODEC
};
