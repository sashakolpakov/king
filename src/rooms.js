// The PHP admission head normalizes room names before creating a session.
export function roomName(value) {
  return typeof value === 'string' && /^[a-zA-Z0-9_-]{1,80}$/.test(value) ? value.toLowerCase() : '';
}

export function newRoom() {
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  return 'room-' + Array.from(bytes, value => value.toString(16).padStart(2, '0')).join('');
}

export function readRoom(value, origin) {
  const input = value.trim();
  const name = roomName(input);
  if (name) return name;
  if (/^https?:\/\//i.test(input)) {
    let url;
    try { url = new URL(input); }
    catch { throw Error('This invite is invalid. Ask for a new room link.'); }
    if (url.origin !== origin || url.username || url.password) {
      throw Error('This invite uses a different host. Open the original link in your browser.');
    }
    const room = roomName(url.searchParams.get('room'));
    if (room && ['/', '/index.html'].includes(url.pathname) && url.searchParams.getAll('room').length === 1) return room;
    throw Error('This invite is invalid. Ask for a new room link.');
  }
  throw Error('Use 1–80 letters, numbers, dashes or underscores, or paste a room link.');
}

export function isLoopback(hostname) {
  return ['localhost', '[::1]'].includes(hostname) || /^127\.\d+\.\d+\.\d+$/.test(hostname);
}

export function roomLinks(location, room, config = {}) {
  const url = new URL('/', location.origin);
  url.searchParams.set('room', room);
  if (!isLoopback(url.hostname)) return [{ label: 'This host', url }];
  const links = [];
  const port = config.httpsPort;
  if (Number.isInteger(port) && port > 0 && port <= 65535) {
    for (const address of new Set(config.lanAddresses || [])) {
      if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(address) || isLoopback(address)) continue;
      if (address.split('.').some(byte => Number(byte) > 255)) continue;
      const lan = new URL('https://' + address + ':' + port + '/');
      lan.search = url.search;
      links.push({ label: 'Local network · ' + address, url: lan });
    }
  }
  links.push({ label: 'This computer only', url });
  return links;
}
