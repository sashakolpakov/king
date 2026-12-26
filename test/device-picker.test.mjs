import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { createDevicePicker } from '../src/device-picker.js';

function setup(t) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'Option');
  globalThis.Option = class {
    constructor(textContent, value) { Object.assign(this, { textContent, value }); }
  };
  t.after(() => previous ? Object.defineProperty(globalThis, 'Option', previous) : delete globalThis.Option);
  const controls = new Map();
  const $ = key => {
    if (!controls.has(key)) controls.set(key, {
      showModal() { this.open = true; }, close() { this.open = false; },
      replaceChildren(...options) { this.options = options; },
    });
    return controls.get(key);
  };
  const devices = new EventTarget();
  const list = [
    { kind: 'audioinput', deviceId: 'default', label: 'Default microphone' },
    { kind: 'audioinput', deviceId: 'desk', label: 'Desk mic' },
    { kind: 'videoinput', deviceId: 'cam', label: 'Webcam' },
    { kind: 'audiooutput', deviceId: 'headset', label: 'Headphones' },
  ];
  devices.enumerateDevices = async () => list;
  const changes = [], gain = { value: 1, setTargetAtTime(value) { this.value = value; } };
  const media = {
    microphone: false, camera: true, stream: { getTracks: () => [{ kind: 'audio', readyState: 'live' }] },
    audioContext: { sinkId: '', async setSinkId(id) { this.sinkId = id; } }, output: { gain },
  };
  const options = { $, devices, activeMedia: () => media, notify: assert.fail,
    switchSource: (kind, id) => changes.push([kind, id]) };
  async function select(key, id) {
    $(key).value = id;
    await $(key).onchange();
  }
  return { $, options, list, select, media, gain, changes };
}

test('device selection is scoped to inputs, never unmutes, and adjusts only local playback', async t => {
  const { $, options, select, gain, changes, media, list } = setup(t);
  const picker = createDevicePicker(options);
  await $('call-devices').onclick();
  assert.deepEqual($('audio-input').options.map(o => o.value), ['', 'desk']);
  assert.deepEqual($('video-input').options.map(o => o.value), ['', 'cam']);
  assert.equal(picker.forEnable('audio'), undefined, 'initial unmute reuses the existing track');
  await select('audio-input', 'desk');
  assert.equal(picker.forEnable('audio'), 'desk');
  assert.equal(media.microphone, false);
  assert.deepEqual(changes, []);
  picker.enabled('audio');
  assert.equal(picker.forEnable('audio'), undefined);
  await select('video-input', 'cam');
  assert.deepEqual(changes, [['video', 'cam']]);
  await select('audio-output', 'headset');
  assert.equal(media.audioContext.sinkId, 'headset');
  $('volume').value = '45';
  $('volume').oninput();
  assert.equal(gain.value, .45);
  assert.equal($('volume-value').textContent, '45%');
  assert.equal(changes.length, 1);
  list.splice(2, 1);
  options.devices.dispatchEvent(new Event('devicechange'));
  await setImmediate();
  assert.equal($('video-input').value, 'cam');
  assert.match($('video-input').options.at(-1).textContent, /Unavailable/);
  assert.equal(changes.length, 1, 'unplugging never chooses a fallback camera');
});

test('failed and stale switches do not replace working preferences', async t => {
  const { $, options, select, media } = setup(t);
  const pending = Promise.withResolvers();
  const picker = createDevicePicker({ ...options, switchSource: () => pending.promise });
  media.audioContext.setSinkId = async () => { throw Error('denied'); };
  await $('call-devices').onclick();
  await select('audio-output', 'headset');
  assert.match($('device-status').textContent, /Could not switch/);
  assert.equal($('audio-output').value, '');
  const request = select('video-input', 'cam');
  picker.reset();
  pending.resolve();
  await request;
  assert.equal(picker.selected.video, '');
  assert.equal($('device-dialog').open, false);
  assert.deepEqual($('video-input').options, []);
});

test('late enumeration cannot undo a device update or re-open a closed settings panel', async t => {
  const { $, options, list } = setup(t);
  const old = Promise.withResolvers();
  const enumerate = options.devices.enumerateDevices;
  options.devices.enumerateDevices = () => old.promise;
  const picker = createDevicePicker({ ...options, activeMedia: () => null });
  const first = $('lobby-devices').onclick();
  options.devices.enumerateDevices = enumerate;
  options.devices.dispatchEvent(new Event('devicechange'));
  await setImmediate();
  old.resolve([]);
  await first;
  assert.equal($('output-controls').hidden, true);
  assert.equal($('video-input').options[1].value, list[2].deviceId);
  picker.reset();
  options.devices.dispatchEvent(new Event('devicechange'));
  assert.equal($('device-dialog').open, false);
});
