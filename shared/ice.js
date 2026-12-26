// Discovery is allowed; infrastructure media relays are not part of KingRT.
export function peerIceServers(servers = []) {
  if (!Array.isArray(servers) || servers.length > 16) throw new TypeError('Specify at most 16 STUN discovery servers');
  return servers.map(server => {
    const urls = typeof server?.urls === 'string' ? [server.urls] : server?.urls;
    if (!Array.isArray(urls) || !urls.length || urls.length > 16 || urls.some(url =>
      typeof url !== 'string' || url.length > 2048 || !/^stuns?:[^\s/?#@]+$/i.test(url))) {
      throw new TypeError('KingRT is peer-only: TURN relays are disabled; configure STUN discovery servers only');
    }
    return { urls: typeof server.urls === 'string' ? server.urls : [...urls] };
  });
}

export function isRelayCandidate(candidate) {
  return candidate?.type === 'relay' || /(?:^|\s)typ\s+relay(?:\s|$)/i.test(candidate?.candidate || '');
}

// Candidates can arrive inside SDP as well as through trickle ICE. Preserve
// the negotiated transport and all direct candidates while removing relays.
export function peerDescription(description) {
  return { type: description.type, sdp: description.sdp.split(/(?<=\n)/)
    .filter(line => !/^a=candidate:/i.test(line) || !isRelayCandidate({ candidate: line })).join('') };
}
