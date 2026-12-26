// Device IDs and labels stay in this tab. Enumerating devices never opens a stream.
const kinds = ['audio', 'video', 'output'];
const labels = { audio: 'Microphone', video: 'Camera', output: 'Speaker' };
const deviceKinds = { audio: 'audioinput', video: 'videoinput', output: 'audiooutput' };

export function createDevicePicker({ $, activeMedia, switchSource, notify, devices = navigator.mediaDevices }) {
  const dialog = $('device-dialog');
  const fields = { audio: $('audio-input'), video: $('video-input'), output: $('audio-output') };
  const selected = { audio: '', video: '' };
  const deferred = new Set();
  let revision = 0, switching = null;
  const message = text => { $('device-status').textContent = text; };

  function refreshVolume() {
    const gain = activeMedia()?.output?.gain;
    $('output-controls').hidden = !gain;
    if (!gain) return;
    $('volume').value = Math.round(gain.value * 100);
    $('volume-value').textContent = $('volume').value + '%';
  }

  $('volume').oninput = () => {
    const media = activeMedia();
    if (!media?.output) return;
    const percent = Number($('volume').value);
    media.output.gain.setTargetAtTime(percent / 100, media.audioContext.currentTime, .01);
    $('volume-value').textContent = percent + '%';
  };

  async function refresh() {
    if (!dialog.open || switching) return;
    const ticket = ++revision;
    const media = activeMedia();
    const canRoute = Boolean(media?.audioContext?.setSinkId);
    $('speaker-picker').hidden = !canRoute;
    $('device-hint').textContent = media
      ? 'Changes apply immediately. Devices that are off stay off.'
      : 'Choose what to use for preview and calls. Device names may appear only after you allow access.';
    for (const field of Object.values(fields)) field.disabled = true;
    let list = [];
    try { list = await devices.enumerateDevices(); }
    catch {
      if (ticket === revision) message('Device list unavailable. You can still use your browser defaults.');
    }
    if (ticket !== revision || !dialog.open) return;
    if (!list.some(item => item.deviceId && item.kind.endsWith('input')) && list.length && media) {
      message('Your browser hides device names until you allow camera or microphone access.');
    }
    for (const kind of kinds) {
      if (kind === 'output' && !canRoute) continue;
      const choices = list.filter(item => item.kind === deviceKinds[kind] && item.deviceId);
      const sink = media?.audioContext?.sinkId;
      const id = kind === 'output' ? (typeof sink === 'string' && sink !== 'default' ? sink : '') : selected[kind];
      const options = [new Option('Browser default', '')];
      for (const item of choices) {
        if (item.deviceId === 'default') {
          if (item.label) options[0].textContent = item.label;
        } else options.push(new Option(item.label || labels[kind] + ' ' + options.length, item.deviceId));
      }
      // A disconnected selection must never silently redirect capture.
      if (id && !options.some(option => option.value === id)) options.push(new Option('Unavailable ' + labels[kind].toLowerCase(), id));
      fields[kind].replaceChildren(...options);
      fields[kind].value = id || '';
      fields[kind].disabled = options.length < 2;
    }
  }

  async function choose(kind) {
    const media = activeMedia();
    const id = fields[kind].value;
    if (switching || !dialog.open) return;
    const token = switching = {};
    revision++;
    for (const field of Object.values(fields)) field.disabled = true;
    message('Switching device…');
    try {
      if (kind === 'output') {
        await media.audioContext.setSinkId(id);
      } else {
        const active = kind === 'audio' ? media?.microphone : media?.camera;
        if (!media || active) await switchSource(kind, id);
        if (switching !== token) return;
        selected[kind] = id;
        if (media && !active) deferred.add(kind);
        else deferred.delete(kind);
      }
      if (switching === token) {
        if (!media) message('Selection saved. Use Check devices to preview it.');
        else message(deferred.has(kind) ? labels[kind] + ' will switch when you turn it on.' : 'Device changed.');
      }
    } catch (error) {
      if (switching !== token) return;
      const text = error.name === 'AbortError' ? 'Change canceled.' :
        kind === 'output' ? 'Could not switch speakers. Check your browser permissions.' : error.message;
      if (dialog.open) message(text);
      else notify(text);
    } finally {
      if (switching === token) { switching = null; await refresh(); }
    }
  }

  for (const kind of kinds) fields[kind].onchange = () => choose(kind);
  devices?.addEventListener?.('devicechange', refresh);
  function open() {
    if (dialog.open) return;
    message(switching ? 'Switching device…' : '');
    dialog.showModal();
    refreshVolume();
    return refresh();
  }
  $('lobby-devices').onclick = $('call-devices').onclick = open;

  return {
    selected,
    // Omitting the ID when unmuting keeps a previously acquired track.
    forEnable(kind) {
      const cached = activeMedia()?.stream?.getTracks().some(track => track.kind === kind && track.readyState === 'live');
      return deferred.has(kind) || !cached ? selected[kind] : undefined;
    },
    enabled(kind) { deferred.delete(kind); },
    reset() {
      revision++;
      switching = null;
      deferred.clear();
      dialog.close();
      for (const field of Object.values(fields)) field.replaceChildren();
    },
  };
}
