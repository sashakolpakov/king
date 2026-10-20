const DEFAULT_PROFILE = Object.freeze({ uploadMbps: null, downloadMbps: null, latencyMs: 0,
  packetLossPercent: 0, packetQueueLength: 0, packetReordering: false });
const FIELDS = new Set(Object.keys(DEFAULT_PROFILE));

function checkedProfile(base, patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new TypeError('RTC network profile must be an object');
  for (const key of Object.keys(patch)) if (!FIELDS.has(key)) throw new TypeError(`Unknown RTC network condition: ${key}`);
  const profile = { ...base, ...patch };
  for (const key of ['uploadMbps', 'downloadMbps']) if (profile[key] !== null && (!Number.isFinite(profile[key]) || profile[key] <= 0 || profile[key] > 10_000)) throw new TypeError(`${key} must be positive Mbps or null for unlimited`);
  if (!Number.isFinite(profile.latencyMs) || profile.latencyMs < 0 || profile.latencyMs > 60_000) throw new TypeError('latencyMs must be between 0 and 60000');
  if (!Number.isFinite(profile.packetLossPercent) || profile.packetLossPercent < 0 || profile.packetLossPercent > 100) throw new TypeError('packetLossPercent must be between 0 and 100');
  if (!Number.isInteger(profile.packetQueueLength) || profile.packetQueueLength < 0 || profile.packetQueueLength > 100_000) throw new TypeError('packetQueueLength must be a nonnegative bounded integer');
  if (typeof profile.packetReordering !== 'boolean') throw new TypeError('packetReordering must be boolean');
  return profile;
}

function conditions(profile) {
  return { urlPattern: '', offline: false, latency: profile.latencyMs,
    uploadThroughput: profile.uploadMbps === null ? -1 : profile.uploadMbps * 1_000_000 / 8,
    downloadThroughput: profile.downloadMbps === null ? -1 : profile.downloadMbps * 1_000_000 / 8,
    packetLoss: profile.packetLossPercent, packetQueueLength: profile.packetQueueLength,
    packetReordering: profile.packetReordering };
}

/**
 * Install AFTER page navigation and BEFORE any RTC sockets are created. A
 * successful CDP response is API acceptance, not proof of effective shaping;
 * measure selected UDP counters with sampleRtcTransport/diffRtcTransport.
 * Every update keeps an explicit global rule in the same CDP session. Never
 * clear the rule list between phases: existing UDP sockets cannot reattach.
 */
export async function installRtcNetwork(page, initialProfile = {}) {
  let profile = checkedProfile(DEFAULT_PROFILE, initialProfile);
  const session = await page.context().newCDPSession(page);
  let browser;
  let revision = 0, ruleId = null, disposed = false;
  let operations = Promise.resolve();
  const state = () => ({ api: 'Network.emulateNetworkConditionsByRule', apiAccepted: revision > 0,
    browser: { ...browser }, revision, ruleId, profile: { ...profile }, conditions: conditions(profile) });
  const serialize = task => {
    const result = operations.then(task);
    operations = result.catch(() => {});
    return result;
  };
  const apply = async next => {
    const result = await session.send('Network.emulateNetworkConditionsByRule', {
      offline: false, matchedNetworkConditions: [conditions(next)],
    });
    if (!Array.isArray(result.ruleIds) || result.ruleIds.length !== 1 || typeof result.ruleIds[0] !== 'string' || !result.ruleIds[0].length) throw new Error('Chrome did not acknowledge the global RTC network rule');
    profile = next; ruleId = result.ruleIds[0]; revision++;
    return state();
  };
  try {
    const version = await session.send('Browser.getVersion');
    const major = Number(/\/(\d+)/.exec(version.product)?.[1]);
    if (!Number.isInteger(major) || !major || typeof version.protocolVersion !== 'string') throw new Error('Chrome did not report its version and protocol version');
    browser = { product: version.product, major, protocolVersion: version.protocolVersion, revision: version.revision };
    await session.send('Network.enable');
    await apply(profile);
  } catch (error) {
    await session.detach().catch(() => {});
    throw new Error(`RTC shaping API is unavailable or rejected by ${browser?.product || 'this browser'}`, { cause: error });
  }
  return {
    state,
    update: patch => serialize(async () => {
      if (disposed) throw new Error('RTC network controller has been disposed');
      return apply(checkedProfile(profile, patch));
    }),
    neutral: () => serialize(async () => {
      if (disposed) throw new Error('RTC network controller has been disposed');
      return apply({ ...DEFAULT_PROFILE });
    }),
    // Call after closing/leaving the RTC peers. Detaching removes the network
    // interceptor, so neutral() is the way to restore an active connection.
    dispose: () => serialize(async () => {
      if (disposed) return;
      disposed = true;
      await session.detach();
    }),
  };
}

/** Sanitized raw selected-candidate counters from the application's RTC links. */
export async function sampleRtcTransport(page, { appGlobal = '__kingrt' } = {}) {
  if (typeof appGlobal !== 'string' || !appGlobal.length || appGlobal.length > 100) throw new TypeError('appGlobal must name the test application object');
  return page.evaluate(async appGlobal => {
    const mesh = window[appGlobal]?.mesh;
    if (!mesh?.links || typeof mesh.links.entries !== 'function') throw new Error('The application mesh is unavailable for RTC measurement');
    const finite = value => Number.isFinite(value) && value >= 0 ? value : null;
    const candidateType = value => ['host', 'srflx', 'prflx', 'relay'].includes(value) ? value : null;
    const entries = await Promise.all([...mesh.links].map(async ([peerId, record]) => {
      try {
        const report = await record.pc.getStats();
        if (mesh.links.get(peerId) !== record || record.closed) return null;
        const values = [...report.values()];
        const transport = values.find(value => value.type === 'transport' && value.selectedCandidatePairId);
        // A formerly nominated pair can remain in the report after selection
        // changes. Require the transport's actual selected-pair reference.
        const pair = transport ? report.get(transport.selectedCandidatePairId) : null;
        const local = pair ? report.get(pair.localCandidateId) : null;
        const remote = pair ? report.get(pair.remoteCandidateId) : null;
        return { peerId, connectionCreatedAt: finite(record.created), connectionState: record.pc.connectionState,
          channelState: record.channel?.readyState ?? null, bufferedAmount: finite(record.channel?.bufferedAmount),
          selected: pair ? { id: pair.id, state: pair.state, nominated: pair.nominated === true,
            protocol: ['udp', 'tcp'].includes(local?.protocol?.toLowerCase()) ? local.protocol.toLowerCase() : null,
            localCandidateType: candidateType(local?.candidateType), remoteCandidateType: candidateType(remote?.candidateType),
            bytesSent: finite(pair.bytesSent), bytesReceived: finite(pair.bytesReceived),
            packetsSent: finite(pair.packetsSent), packetsReceived: finite(pair.packetsReceived),
            roundTripTimeMs: finite(pair.currentRoundTripTime) === null ? null : pair.currentRoundTripTime * 1000,
            packetsDiscardedOnSend: finite(pair.packetsDiscardedOnSend), bytesDiscardedOnSend: finite(pair.bytesDiscardedOnSend) } : null };
      } catch (error) { return { peerId, error: String(error.name).slice(0, 64), selected: null }; }
    }));
    return { at: Date.now(), links: entries.filter(Boolean) };
  }, appGlobal);
}

/**
 * Calculate transport rates only for unchanged selected UDP pairs with
 * monotonic counters. Aggregate values cover measured links only; require
 * completeInterval when comparing a whole participant's bandwidth profile.
 */
export function diffRtcTransport(previous, current) {
  if (!previous || !current || !Array.isArray(previous.links) || !Array.isArray(current.links)) throw new TypeError('RTC snapshots must contain links');
  const intervalMs = current.at - previous.at;
  const before = new Map(previous.links.map(link => [link.peerId, link]));
  let bytesSent = 0, bytesReceived = 0;
  const links = current.links.map(link => {
    const old = before.get(link.peerId);
    let reason = null;
    if (!Number.isFinite(intervalMs) || intervalMs <= 0) reason = 'invalid_interval';
    else if (!old?.selected || !link.selected) reason = 'no_selected_pair';
    else if (typeof old.selected.id !== 'string' || !old.selected.id.length || typeof link.selected.id !== 'string' || !link.selected.id.length) reason = 'missing_pair_identity';
    else if (old.selected.id !== link.selected.id || old.connectionCreatedAt !== link.connectionCreatedAt) reason = 'pair_changed';
    else if (old.selected.protocol !== 'udp' || link.selected.protocol !== 'udp') reason = 'not_udp';
    else if (![old.selected.bytesSent, old.selected.bytesReceived, link.selected.bytesSent, link.selected.bytesReceived].every(value => Number.isFinite(value) && value >= 0)) reason = 'missing_counters';
    else if (link.selected.bytesSent < old.selected.bytesSent || link.selected.bytesReceived < old.selected.bytesReceived) reason = 'counter_reset';
    if (reason) return { peerId: link.peerId, measured: false, reason };
    const sent = link.selected.bytesSent - old.selected.bytesSent;
    const received = link.selected.bytesReceived - old.selected.bytesReceived;
    bytesSent += sent; bytesReceived += received;
    return { peerId: link.peerId, measured: true, bytesSent: sent, bytesReceived: received,
      sendBytesPerSecond: sent * 1000 / intervalMs, receiveBytesPerSecond: received * 1000 / intervalMs };
  });
  const measuredLinks = links.filter(link => link.measured).length;
  return { intervalMs, measuredLinks, skippedLinks: links.length - measuredLinks,
    completeInterval: measuredLinks > 0 && measuredLinks === links.length && links.length === previous.links.length,
    bytesSent, bytesReceived,
    sendBytesPerSecond: measuredLinks ? bytesSent * 1000 / intervalMs : null,
    receiveBytesPerSecond: measuredLinks ? bytesReceived * 1000 / intervalMs : null,
    sendBitsPerSecond: measuredLinks ? bytesSent * 8000 / intervalMs : null,
    receiveBitsPerSecond: measuredLinks ? bytesReceived * 8000 / intervalMs : null,
    links };
}
