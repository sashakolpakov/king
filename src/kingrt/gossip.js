// KingRT upstream 1c438d82: original GossipController/routing with native C/WASM IIBIN; MIT LICENSE.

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
// src/kingrt/source/iibinCodec.ts
import { IIBINDecoder, IIBINEncoder, MessageType } from "./iibin-wasm.js";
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
