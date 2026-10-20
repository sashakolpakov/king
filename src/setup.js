const config = await fetch('/api/config').then(response => response.json());
document.getElementById('fingerprint').textContent = config.certificateFingerprint ? `Host certificate authority SHA-256: ${config.certificateFingerprint}` : 'This host has not enabled HTTPS. Ask its owner for a secure invite.';
if (['localhost', '127.0.0.1', '[::1]'].includes(location.hostname)) document.getElementById('local-link').href = '/';
