import { createKingAudioCodec } from './codecs/king-audio-codec.js';

const rate = 48000, frameSamples = 960, count = rate * 3;
const element = id => document.getElementById(id);
let original, reconstructed, context, playing, revision = 0, pageClosed = false, playRevision = 0;

function generate(type) {
  const samples = new Float32Array(count);
  let seed = 321;
  for (let index = 0; index < count; index++) {
    const t = index / rate, fade = Math.min(1, t / .02, (3 - t) / .02);
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    const noise = seed / 2147483648 - 1;
    let value;
    if (type === 'quiet') value = .005 * Math.sin(2 * Math.PI * 500 * t);
    else if (type === 'high') value = .1 * Math.sin(2 * Math.PI * 10000 * t);
    else if (type === 'chord') value = .12 * [220, 277.18, 329.63, 440].reduce((sum, frequency) => sum + Math.sin(2 * Math.PI * frequency * t), 0);
    else if (type === 'transient') value = .6 * Math.exp(-((t * 5) % 1) * 40) * noise;
    else {
      const envelope = (.4 + .6 * Math.sin(Math.PI * t * 2) ** 2) * Math.min(1, ((t * 3) % 1) * 8);
      value = envelope * (.2 * Math.sin(2 * Math.PI * 120 * t) + .1 * Math.sin(2 * Math.PI * 720 * t) +
        .06 * Math.sin(2 * Math.PI * 1320 * t) + .025 * noise);
    }
    samples[index] = value * fade;
  }
  return samples;
}
function stop() {
  playRevision++;
  if (playing) { try { playing.stop(); } catch {} playing.disconnect(); playing = null; }
}
function invalidate() {
  revision++; stop(); original = reconstructed = null;
  element('play-original').disabled = element('play-king').disabled = true;
  element('metrics').hidden = true;
  element('status').textContent = 'Prepare a new comparison for these settings.';
}
element('signal').addEventListener('change', invalidate);
element('precision').addEventListener('change', invalidate);
element('stop').addEventListener('click', () => { stop(); element('status').textContent = 'Playback stopped.'; });
element('prepare').addEventListener('click', async () => {
  invalidate(); const currentRevision = revision;
  let encoder, decoder;
  element('error').textContent = ''; element('prepare').disabled = true;
  element('status').textContent = 'Preparing generated audio…';
  try {
    const precisionBits = Number(element('precision').value), source = generate(element('signal').value);
    encoder = await createKingAudioCodec({ precisionBits });
    decoder = await createKingAudioCodec();
    const result = new Float32Array(count);
    let bytes = 0, codecMs = 0;
    for (let offset = 0; offset < count; offset += frameSamples) {
      if (currentRevision !== revision || pageClosed) return;
      const start = performance.now(), packet = encoder.encode(source.subarray(offset, offset + frameSamples));
      const samples = decoder.decode(packet);
      codecMs += performance.now() - start; bytes += packet.byteLength; result.set(samples, offset);
      if (offset % (frameSamples * 20) === 0) await new Promise(resolve => setTimeout(resolve, 0));
    }
    if (currentRevision !== revision || pageClosed) return;
    let energy = 0, error = 0;
    for (let index = 0; index < count; index++) { energy += source[index] ** 2; error += (source[index] - result[index]) ** 2; }
    original = source; reconstructed = result;
    element('metrics').textContent = `${(bytes * 8 / 3 / 1000).toFixed(1)} kbit/s codec data (network overhead excluded)\n` +
      `${error ? (10 * Math.log10(energy / error)).toFixed(1) : '∞'} dB signal-to-noise ratio\n` +
      `${codecMs.toFixed(1)} ms to encode and decode 3 seconds\n48 kHz mono · 20 ms independent packets · ${precisionBits}-bit precision`;
    element('metrics').hidden = false;
    element('play-original').disabled = element('play-king').disabled = false;
    element('status').textContent = 'Ready. Compare the original and decoded sound.';
  } catch (error) { element('error').textContent = error.message; element('status').textContent = 'Comparison failed.'; }
  finally { encoder?.close(); decoder?.close(); element('prepare').disabled = false; }
});
async function play(samples, label) {
  if (!samples || pageClosed) return;
  stop(); const currentPlay = playRevision; element('error').textContent = '';
  try {
    context ||= new AudioContext({ sampleRate: rate, latencyHint: 'interactive' });
    await context.resume();
    if (pageClosed || currentPlay !== playRevision) return;
    const buffer = context.createBuffer(1, samples.length, rate); buffer.copyToChannel(samples, 0);
    const source = context.createBufferSource(), gain = context.createGain();
    gain.gain.value = .2; source.buffer = buffer; source.connect(gain).connect(context.destination);
    playing = source;
    source.onended = () => { source.disconnect(); gain.disconnect(); if (playing === source) { playing = null; element('status').textContent = 'Playback finished.'; } };
    source.start(); element('status').textContent = `Playing ${label}.`;
  } catch (error) { element('error').textContent = error.message; }
}
element('play-original').addEventListener('click', () => { void play(original, 'original'); });
element('play-king').addEventListener('click', () => { void play(reconstructed, 'King codec'); });
window.addEventListener('pagehide', () => { pageClosed = true; revision++; stop(); void context?.close(); });

window.addEventListener('pageshow', () => { pageClosed = false; if (context?.state === 'closed') context = null; });
