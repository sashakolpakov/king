const api = window.kingrtHost;
const element = id => document.getElementById(id);
let current;

function feedback(message, error = false) {
  element('feedback').textContent = message;
  element('feedback').className = error ? 'error' : '';
}

async function action(callback, message) {
  try {
    const result = await callback();
    feedback(typeof message === 'function' ? message(result) : message || '');
  } catch (error) {
    feedback(error.message.replace(/^Error invoking remote method '[^']+': Error: /, ''), true);
  }
}

function room() {
  return element('room').value.trim() || 'friends';
}

function render(state) {
  current = state;
  const labels = { starting: 'Starting…', running: 'Your server is running', stopping: 'Stopping…', stopped: 'Server stopped', error: 'Server needs attention' };
  element('status-label').textContent = labels[state.status] || state.status;
  element('status-message').textContent = state.message;
  element('status-indicator').className = `indicator ${state.status}`;
  element('certificate-fingerprint').textContent = state.certificateFingerprint || 'Available when the server is ready.';
  const busy = state.status === 'starting' || state.status === 'stopping';
  element('open-call').disabled = state.status !== 'running';
  element('stop').disabled = state.status !== 'running';
  element('start').disabled = busy;
  if (document.activeElement !== element('http-port')) element('http-port').value = state.settings.port;
  if (document.activeElement !== element('https-port')) element('https-port').value = state.settings.httpsPort;
  renderLinks();
}

function renderLinks() {
  const container = element('lan-links');
  container.replaceChildren();
  if (!current?.lanURLs.length) {
    const message = document.createElement('p');
    message.className = 'muted';
    message.textContent = current?.status === 'running'
      ? 'No local network address found. Connect this computer to Wi-Fi or Ethernet, then start the server again.'
      : 'Network links will appear when the server is ready.';
    container.append(message);
    return;
  }
  current.lanURLs.forEach((base, lanIndex) => {
    const row = document.createElement('div');
    row.className = 'link-row';
    const code = document.createElement('code');
    const link = new URL(base);
    link.searchParams.set('room', room());
    code.textContent = link.href;
    const copy = document.createElement('button');
    copy.textContent = 'Copy invite';
    copy.addEventListener('click', () => action(() => api.copy({ kind: 'lan', lanIndex, room: room() }), result => {
      if (result.copied) return 'Invite copied. Share it with someone on your network.';
      const range = document.createRange();
      range.selectNodeContents(code);
      const selection = window.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
      return 'System clipboard unavailable. The invite is selected; use your system Copy command.';
    }));
    row.append(code, copy);
    container.append(row);
  });
}

element('room').addEventListener('input', renderLinks);
element('open-call').addEventListener('click', () => action(() => api.open({ kind: 'local', room: room() })));
element('certificate').addEventListener('click', () => action(() => api.certificate(), result => result.canceled ? '' : 'Public certificate saved. Share this file with your guests.'));
element('start').addEventListener('click', () => action(() => api.start({ port: Number(element('http-port').value), httpsPort: Number(element('https-port').value) })));
element('stop').addEventListener('click', () => action(() => api.stop()));
element('quit').addEventListener('click', () => api.quit());
api.onState(render);
api.state().then(render).catch(error => feedback(error.message, true));
