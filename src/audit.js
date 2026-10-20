// Live-test diagnostics contain counters and connection state, never media,
// SDP, ICE candidates, device identifiers or credentials. Disabled by default.
const NUMBERS = ['receivedAudio', 'receivedVideo', 'forwarded', 'sentBytes', 'receivedBytes', 'dropped', 'neighbors', 'channels', 'participants', 'decodedAudio', 'decodedVideo', 'audioPackets', 'videoFrames', 'playedAudio', 'audioLevel', 'epoch', 'reassemblyBytes', 'seenPackets'];
const PLAYOUT_NUMBERS = ['completedAudio', 'concealedAudio', 'completedConcealedAudio', 'audioUnderruns', 'audioSkipped'];

// Keep the original schema for older running heads. An advertised field only
// enables a known bounded counter; it cannot authorize arbitrary client data.
export function buildAuditStats(source, advertisedFields) {
  const optional = Array.isArray(advertisedFields) ? PLAYOUT_NUMBERS.filter(key => advertisedFields.includes(key)) : [];
  const stats = {};
  for (const key of [...NUMBERS, ...optional]) {
    const value = source[key];
    if (Number.isFinite(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER) stats[key] = value;
  }
  for (const key of ['audioState', 'videoCodec', 'audioSuspended']) if (source[key] !== undefined) stats[key] = source[key];
  return stats;
}

export async function installAudit(mesh) {
  let config;
  try { config = await fetch('/api/config').then(response => response.json()); } catch { return; }
  if (config.auditEnabled !== true) return;
  // An already running older head accepts the same counters but restricts its
  // optional runtime tag. Omit an unadvertised tag instead of claiming an old
  // runtime or provoking repeated diagnostic errors during a client upgrade.
  const runtimeVersion = config.auditRuntimeVersions?.includes?.(mesh.runtimeVersion) ? mesh.runtimeVersion : undefined;
  const notice = document.createElement('p');
  notice.className = 'audit-notice';
  notice.textContent = 'Live test monitoring is on: connection and delivery metrics only. Camera and microphone content is not recorded.';
  document.querySelector('main').append(notice);
  const send = () => {
    if (!mesh.id || mesh.state !== 'joined') return;
    const stats = buildAuditStats(mesh.stats, config.auditFields);
    const links = [...mesh.links].map(([peer, link]) => ({ peer,
      connection: link.pc.connectionState, ice: link.pc.iceConnectionState,
      channel: link.channel?.readyState || null, buffered: link.channel?.bufferedAmount || 0,
      signalingState: link.pc.signalingState, iceGatheringState: link.pc.iceGatheringState,
      localDescriptionType: link.pc.localDescription?.type || null,
      remoteDescriptionType: link.pc.remoteDescription?.type || null,
    }));
    const media = mesh.media;
    const local = { microphone: Boolean(media?.microphone), camera: Boolean(media?.camera),
      captureMode: media?.captureNode?.port ? 'worklet' : media?.captureNode ? 'script' : null,
      audioSampleRate: media?.audioContext?.sampleRate || null,
      lastAudioCaptureAt: media?.lastAudioCaptureAt || null, capabilitiesVp8: Boolean(media?.capabilities?.vp8),
      audioTracks: media?.stream?.getAudioTracks().length || 0, videoTracks: media?.stream?.getVideoTracks().length || 0,
      audioState: media?.audioContext?.state || 'closed',
    };
    mesh.sendSignal({ type: 'diagnostic', sample: { ...(runtimeVersion ? { runtimeVersion } : {}), state: mesh.state, stats, links, local } });
  };
  const timer = setInterval(send, 2000);
  window.addEventListener('pagehide', () => clearInterval(timer), { once: true });
}
