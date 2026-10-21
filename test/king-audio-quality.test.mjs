import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  createAudioCorpus, makeTone, compareAudio, toneProjection, loadCodecForAudit,
  auditFidelity, auditLossRecovery, auditResources, auditWireCost,
} from '../scripts/audit-king-audio.mjs';

// These are minimum engineering regression floors for this prototype, chosen
// before its measured results. They are not transparent-audio, intelligibility
// or Opus-parity claims. A codec revision must improve a failure, not silently
// narrow the corpus or lower a floor to make it pass.
const MINIMUM_PROTOTYPE_SNR_DB = 30;
const MAXIMUM_FUNDAMENTAL_GAIN_ERROR_DB = 0.25;
const MAXIMUM_ALIAS_PROBE_DB = -35;
const MAXIMUM_BOUNDARY_RESIDUAL_JUMP = 0.025;

test('quality metrics identify gain errors, missing quiet audio and full-band aliasing', () => {
  const input = makeTone({ frequency: 1000, amplitude: 0.001 });
  const unchanged = compareAudio(input, input, { frequency: 1000 });
  assert.equal(unchanged.snrDb, Infinity);
  assert.equal(unchanged.rmsRatio, 1);
  assert.ok(Math.abs(unchanged.fundamentalGainDb) < 1e-9);
  assert.ok(unchanged.thdPlusNoisePercent < 0.00001);
  const muted = compareAudio(input, new Float32Array(input.length), { frequency: 1000 });
  assert.equal(muted.snrDb, 0);
  assert.equal(muted.rmsRatio, 0);
  assert.equal(muted.zeroFraction, 1);
  const doubled = compareAudio(input, Float32Array.from(input, sample => sample * 2), { frequency: 1000 });
  assert.ok(Math.abs(doubled.fundamentalGainDb - 20 * Math.log10(2)) < 1e-6);
  const high = makeTone({ frequency: 14000, amplitude: 0.1 });
  const aliased = makeTone({ frequency: 2000, amplitude: 0.1 });
  assert.ok(toneProjection(high, 14000).amplitude > 0.09999);
  assert.ok(toneProjection(high, 2000).amplitude < 1e-8);
  const failure = compareAudio(high, aliased, { frequency: 14000 });
  assert.ok(failure.snrDb < -2.9);
  assert.ok(failure.aliasProbes.find(item => item.hz === 2000).relativeDb > 100);
});

test('boundary metric subtracts the source discontinuity and the corpus is deterministic', () => {
  const input = new Float32Array(960 * 8).fill(-0.5); input.fill(0.5, 960);
  const same = compareAudio(input, input);
  assert.equal(same.maximumInputBoundaryJump, 1);
  assert.equal(same.maximumBoundaryResidualJump, 0, 'a real input step must not be called codec damage');
  const broken = input.slice(); broken[960] -= 0.125;
  assert.equal(compareAudio(input, broken).maximumBoundaryResidualJump, 0.125);
  const first = createAudioCorpus({ frames: 8 }), second = createAudioCorpus({ frames: 8 });
  assert.equal(first.length, 32);
  assert.deepEqual(first, second);
  assert.ok(first.filter(signal => signal.type === 'tone').some(signal => signal.frequency === 14000 && signal.amplitude === 0.001));
  assert.ok(first.some(signal => signal.type === 'impulse'));
  assert.ok(first.some(signal => signal.type === 'transitions'));
  assert.ok(first.every(signal => signal.samples.length === 960 * 8 && signal.samples.every(value => Number.isFinite(value) && Math.abs(value) <= 1)));
});

const implementation = loadCodecForAudit();

test('actual King audio WASM retains quiet and full-band audio without gain or boundary damage', async () => {
  const result = await auditFidelity(await implementation, { frames: 8 });
  const failures = [];
  for (const item of result.cases) {
    if (item.nonfinite || item.outOfRange) failures.push(`${item.name}: invalid output (${item.nonfinite} nonfinite, ${item.outOfRange} out of range)`);
    if (item.type === 'silence') {
      if (item.outputRms !== 0) failures.push(`${item.name}: nonzero silence RMS ${item.outputRms}`);
      continue;
    }
    if (item.snrDb < MINIMUM_PROTOTYPE_SNR_DB) failures.push(`${item.name}: SNR ${item.snrDb.toFixed(2)} dB < ${MINIMUM_PROTOTYPE_SNR_DB}`);
    if (item.rmsRatio < 0.97 || item.rmsRatio > 1.03) failures.push(`${item.name}: RMS ratio ${item.rmsRatio}`);
    if (item.maximumBoundaryResidualJump > MAXIMUM_BOUNDARY_RESIDUAL_JUMP) failures.push(`${item.name}: additional boundary jump ${item.maximumBoundaryResidualJump}`);
    if (item.type === 'tone') {
      if (Math.abs(item.fundamentalGainDb) > MAXIMUM_FUNDAMENTAL_GAIN_ERROR_DB) failures.push(`${item.name}: gain ${item.fundamentalGainDb.toFixed(3)} dB`);
      for (const alias of item.aliasProbes) if (alias.relativeDb > MAXIMUM_ALIAS_PROBE_DB) failures.push(`${item.name}: unwanted ${alias.hz} Hz ${alias.relativeDb.toFixed(2)} dB relative`);
    }
    assert.ok(item.packetBytes.max <= (await implementation).profile.maxPacketBytes, `${item.name}: bounded native output`);
    assert.ok(item.codecBitrateBps > 0 && Number.isFinite(item.codecBitrateBps));
  }
  assert.deepEqual(failures, [], failures.join('\n'));
});

test('loss concealment is bounded and the first delivered packet fully recovers without prediction history', async () => {
  const result = await auditLossRecovery(await implementation);
  assert.equal(result.allDeliveredFramesIndependentOfLossHistory, true);
  assert.ok(result.concealment.every(item => item.samples === 960 && item.nonfinite === 0 && item.peak <= 1));
  assert.equal(result.concealment[0].rms, 0, 'loss before any audio yields silence');
  const burst = result.concealment.filter(item => item.frame >= 7 && item.frame <= 9);
  assert.ok(burst[1].rms <= burst[0].rms && burst[2].rms <= burst[1].rms, 'successive missing frames cannot increase held-audio energy');
});

test('one encoder and up to nine independent WASM decoders retain fixed heaps during a sequential workload', async () => {
  const result = await auditResources(await implementation, { frames: 160, wallTimeCapMs: 120 });
  assert.deepEqual(result.cases.map(item => item.participants), [1, 3, 10]);
  assert.deepEqual(result.cases.map(item => item.decoders), [0, 2, 9]);
  for (const item of result.cases) {
    assert.equal(item.wasmHeapStable, true);
    assert.ok(item.wasmHeapBytesTotal > 0 && item.wasmHeapBytesTotal <= item.participants * 256 * 1024);
    assert.ok(item.frames > 0 && Number.isFinite(item.processCpuMs) && Number.isFinite(item.checksum));
  }
  // CPU is measured in the standalone audit, never asserted against a noisy
  // shared-host timing threshold or presented as whole-call CPU usage.
});

test('wire cost uses actual original serializers and crypto, and labels its forwarding model', async () => {
  const { profile, create } = await implementation, codec = await create();
  let payload;
  try { payload = codec.encode(makeTone({ length: profile.frameSamples, amplitude: 0.1 })); }
  finally { codec.close(); }
  const result = await auditWireCost([{ signal: 'generated-tone', payload: payload?.payload ?? payload }], profile);
  const measurement = result.cases[0];
  assert.ok(measurement.encryptedFrameBytes > measurement.codecPayloadBytes);
  assert.ok(measurement.applicationBytes > measurement.encryptedFrameBytes);
  assert.equal(measurement.originCodecBitrateBps, measurement.codecPayloadBytes * 8 * 50);
  assert.equal(measurement.modeledTenPeerAverageUploadMbps, measurement.applicationBytes * 8 * 50 * 21 / 1e6);
  assert.equal(result.runtimeAdmissionTested, true);
  assert.equal(result.authenticatedRoundTrips, 1);
  assert.equal(result.discriminatorIsStandIn, false);
  assert.equal(result.networkDeliveryTested, false, 'an in-process authenticated round trip cannot prove network delivery');
});
