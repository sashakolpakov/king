import test from 'node:test';
import assert from 'node:assert/strict';
import { runWaveletAudit } from '../scripts/audit-wavelets.mjs';

const audit = await runWaveletAudit();

test('preserved native Haar reconstructs aligned luma/chroma and strided odd-tail input', () => {
  assert.equal(audit.provenance.preservedNativeSourcesMatchManifest, true);
  assert.equal(audit.provenance.wasmMatchesOriginal, true);
  for (const row of audit.native.native2d.filter(row => row.name !== 'unaligned-negative-control')) {
    assert.ok(row.maxError < .0001, `${row.name}: ${row.maxError}`);
  }
  assert.equal(audit.native.native2d.find(row => row.name === 'fixed-luma-integral').maxError, 0);
  for (const row of audit.native.native1d) {
    assert.ok(row.maxError < .0001, `${row.samples} samples: ${row.maxError}`);
    assert.ok(row.weightedEnergyRelativeError < .000001);
    assert.equal(row.paddingUntouched, true);
  }
});

test('audit identifies native scaling, invalid geometry and zero-step quality rather than calling them audio-safe', () => {
  assert.ok(audit.native.native2d.find(row => row.name === 'unaligned-negative-control').maxError > 1);
  assert.ok(Math.abs(audit.native.quality60.baseStep - .8) < .000001);
  assert.deepEqual(audit.native.quality60.detailSteps.map(value => Math.round(value * 10)), [64, 32, 16]);
  assert.equal(audit.native.quality60.quality100Step, 0);
});

test('audit quarantines broken preserved TypeScript wavelet references from codec reuse', () => {
  for (const row of Object.values(audit.reference)) {
    assert.equal(row.eligibleForCodecReuse, false, 'original reference must be corrected and independently proven before reuse');
    assert.equal(row.reconstructedSamples, 512);
    assert.ok(row.maxErrorFirstInputSamples > 1);
  }
  const haarRamp = audit.reference.haar.correctedLengthRampOutput.map(Math.round);
  assert.deepEqual(haarRamp, [2, 3, 4, 5, 6, 7, 8, 1], 'synthesis retains a one-sample phase delay even after correcting approximation length');
  assert.ok(Math.abs(audit.reference.cdf97.filterSums.hiD.sum) > .4, 'purported CDF97 high-pass incorrectly leaks DC');
});
