import { roomName } from './rooms.js';

const room = roomName(new URL(location.href).searchParams.get('room'));
if (room) {
  for (const link of document.querySelectorAll('a[href="/"]')) link.href = '/?room=' + room;
}
const fingerprint = document.getElementById('fingerprint');
try {
  const response = await fetch('/api/config');
  if (!response.ok) throw Error('Host unavailable');
  const config = await response.json();
  document.getElementById('certificate').hidden = !config.certificateFingerprint;
  fingerprint.textContent = config.certificateFingerprint
    ? 'Host certificate SHA-256 ' + config.certificateFingerprint
    : 'This host has not enabled HTTPS. Ask its owner for a secure invite.';
} catch {
  fingerprint.textContent = 'Could not check the host certificate. Check the network and reload this page.';
}
