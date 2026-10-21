import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createKingAudioCodec, KING_AUDIO_NOISE_WEIGHTS } from '../src/codecs/king-audio-codec.js';

// Independent review fixtures: generated samples only, actual compiled WASM,
// no browser, device capture, network, or retained audio recordings.
const wasmModule = await WebAssembly.compile(await readFile(new URL('../codecs/audio/king-audio.wasm', import.meta.url)));
const N = 960, COUNTS = [30, 30, 60, 120, 240, 480], STARTS = [0, 30, 60, 120, 240, 480];
const create = options => createKingAudioCodec({ wasmModule, ...options });

function updateCrc(packet) {
  let crc = 0xffffffff;
  for (let index = 0; index < packet.length; index++) {
    if (index >= 20 && index < 24) continue;
    crc ^= packet[index];
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  new DataView(packet.buffer, packet.byteOffset, packet.byteLength).setUint32(20, (~crc) >>> 0, true);
}

function coefficientPacket(silenceHeader, band, coefficient) {
  const bits = [];
  const unsigned = (value, count) => {
    for (let bit = count - 1; bit >= 0; bit--) bits.push((value >>> bit) & 1);
  };
  const rice = (value, k) => {
    const quotient = value >>> k;
    for (let index = 0; index < Math.min(quotient, 7); index++) bits.push(0);
    bits.push(1); unsigned(value, quotient < 7 ? k : 20);
  };
  // Descriptor16: direct coefficients, Rice k16. Only one coefficient is
  // nonzero; surrounding zeros use canonical maximal runs.
  if (coefficient) { rice(0, 16); rice(coefficient - 1, 2); }
  rice(2, 16); // zigzag(+1)
  if (coefficient + 1 < COUNTS[band]) { rice(0, 16); rice(COUNTS[band] - coefficient - 2, 2); }
  const packet = new Uint8Array(32 + Math.ceil(bits.length / 8));
  packet.set(silenceHeader.subarray(0, 32));
  const view = new DataView(packet.buffer);
  view.setUint16(12, packet.length - 32, true); view.setFloat32(16, 1, true);
  packet[24 + band] = 16;
  for (let bit = 0; bit < bits.length; bit++) packet[32 + (bit >>> 3)] |= bits[bit] << (7 - (bit & 7));
  updateCrc(packet);
  return packet;
}

test('independent unit-coefficient packets verify all six native synthesis normalization weights', async t => {
  const codec = await create({ precisionBits: 9 }); t.after(() => codec.close());
  const silenceHeader = codec.encode(new Float32Array(N));
  for (let band = 0; band < COUNTS.length; band++) {
    let energy = 0;
    const step = Math.fround(Math.fround(1 / 512) * Math.fround(KING_AUDIO_NOISE_WEIGHTS[band]));
    for (let coefficient = 0; coefficient < COUNTS[band]; coefficient++) {
      const output = codec.decode(coefficientPacket(silenceHeader, band, coefficient));
      for (const sample of output) { assert.ok(Number.isFinite(sample)); energy += (sample / step) ** 2; }
    }
    const measuredWeight = 1 / Math.sqrt(energy / COUNTS[band]);
    assert.ok(Math.abs(measuredWeight - KING_AUDIO_NOISE_WEIGHTS[band]) / measuredWeight < .000001,
      `band ${band}: inverse synthesis weight ${measuredWeight} differs from declared ${KING_AUDIO_NOISE_WEIGHTS[band]}`);
  }
});

// Float64 analysis is independently evaluated from the stated lifting
// equations. An impulse sweep gives each analysis row's exact L1 norm and
// hence its maximum coefficient magnitude over all PCM samples in [-1,1].
function analysisWorkspace() {
  const work = new Float64Array(N), scratch = new Float64Array(N);
  return input => {
    work.set(input);
    for (let n = N; n >= 60; n /= 2) {
      const half = n / 2;
      for (let index = 0; index < half; index++) {
        scratch[index] = work[2 * index];
        scratch[half + index] = work[2 * index + 1] - .5 *
          (work[2 * index] + work[2 * Math.min(index + 1, half - 1)]);
      }
      for (let index = 0; index < half; index++) scratch[index] += .25 *
        (scratch[half + Math.max(index - 1, 0)] + scratch[half + index]);
      work.set(scratch.subarray(0, n));
    }
    return work;
  };
}

test('analysis gain bounds admit worst-case PCM at maximum precision without growing WASM memory', async t => {
  const analyze = analysisWorkspace(), impulse = new Float64Array(N), norms = new Float64Array(N);
  for (let position = 0; position < N; position++) {
    impulse.fill(0); impulse[position] = 1;
    const coefficients = analyze(impulse);
    for (let coefficient = 0; coefficient < N; coefficient++) norms[coefficient] += Math.abs(coefficients[coefficient]);
  }
  const worstRows = STARTS.map((start, band) => {
    let worst = start;
    for (let index = start + 1; index < start + COUNTS[band]; index++) if (norms[index] > norms[worst]) worst = index;
    assert.ok(norms[worst] * 16384 / KING_AUDIO_NOISE_WEIGHTS[band] < 131071,
      `band ${band}: valid PCM can exceed the signed quantizer bound`);
    return worst;
  });
  const signs = worstRows.map(() => new Float32Array(N));
  for (let position = 0; position < N; position++) {
    impulse.fill(0); impulse[position] = 1;
    const coefficients = analyze(impulse);
    for (let band = 0; band < worstRows.length; band++) signs[band][position] = Math.sign(coefficients[worstRows[band]]);
  }
  const codec = await create({ precisionBits: 14 }); t.after(() => codec.close());
  const heapBytes = codec.stats.heapBytes;
  for (const input of signs) {
    const packet = codec.encode(input), output = codec.decode(packet);
    assert.equal(output.length, N);
    assert.ok(output.every(sample => Number.isFinite(sample) && Math.abs(sample) <= 1));
  }
  assert.equal(heapBytes, 131072); assert.equal(codec.stats.heapBytes, heapBytes);
  assert.throws(() => codec.native.memory.grow(1), RangeError, 'the actual module must enforce its maximum memory');
});

test('CRC-recomputed seeded mutations cannot trap, poison concealment, or affect the next independent frame', async t => {
  const codec = await create(), reference = await create(); t.after(() => { codec.close(); reference.close(); });
  let state = 0x1badf00d;
  const random = () => { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; return state; };
  const input = Float32Array.from({ length: N }, (_, index) => .37 * Math.sin(index * .131) + .12 * Math.cos(index * .331));
  const good = codec.encode(input), expected = codec.decode(good);
  const ownedCopy = expected.slice(), heapBytes = codec.stats.heapBytes;
  let accepted = 0, rejected = 0;
  for (let iteration = 0; iteration < 1500; iteration++) {
    assert.deepEqual(codec.decode(good), expected);
    reference.decode(good);
    // Vary the fade position before malformed input to catch a decoder that
    // resets losses, commits partial output, or overwrites the prior waveform.
    for (let loss = 0; loss < iteration % 3; loss++) assert.deepEqual(codec.conceal(), reference.conceal());
    let packet = good.slice();
    switch (iteration % 5) {
      case 0: packet[24 + random() % 6] = random() & 255; break;
      case 1: new DataView(packet.buffer).setUint32(16, random(), true); break;
      case 2:
        for (let flip = 0; flip < 3; flip++) packet[32 + random() % (packet.length - 32)] ^= 1 << (random() % 8);
        break;
      case 3:
        packet = packet.slice(0, 32 + random() % (packet.length - 31));
        new DataView(packet.buffer).setUint16(12, packet.length - 32, true);
        break;
      case 4: packet[5] = 4 + random() % 11; break;
    }
    // Recompute the checksum so mutations exercise entropy, scale, synthesis
    // and canonical bounds beyond the first corruption-detection branch.
    updateCrc(packet);
    let output;
    try { output = codec.decode(packet); }
    catch (error) {
      assert.ok(!(error instanceof WebAssembly.RuntimeError), `WASM trapped at mutation ${iteration}: ${error.message}`);
      rejected++;
      assert.deepEqual(codec.conceal(), reference.conceal(), `rejected mutation ${iteration} changed PLC state`);
    }
    if (output) {
      accepted++;
      assert.equal(output.length, N);
      assert.ok(output.every(sample => Number.isFinite(sample) && Math.abs(sample) <= 1),
        `accepted mutation ${iteration} returned unbounded PCM`);
    }
    assert.deepEqual(expected, ownedCopy, 'previously returned PCM is independent of the native scratch buffers');
  }
  assert.ok(accepted > 100 && rejected > 100, `mutations must cover both bounded decoding and rejection: ${accepted}/${rejected}`);
  assert.equal(codec.stats.heapBytes, heapBytes);
  assert.deepEqual(codec.decode(good), expected, 'a valid independent frame recovers exactly after all mutated inputs');
  t.diagnostic(`seed=0x1badf00d cases=1500 accepted=${accepted} rejected=${rejected}; no traps, unbounded output or poisoned concealment`);
});
