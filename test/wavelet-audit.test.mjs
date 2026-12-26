import test from 'node:test';
import assert from 'node:assert/strict';
import { runWaveletAudit } from '../scripts/audit-wavelets.mjs';

const audit = await runWaveletAudit();

test('preserved native Haar reconstructs aligned luma/chroma and strided odd-tail input', () => {
  assert.equal(audit.provenance.nativeSourcesMatchManifest, true);
  assert.equal(audit.provenance.nativePatchesMatchUpstream, true);
  assert.equal(audit.provenance.generatedOutputsMatchManifest, true);
  assert.equal(audit.provenance.wasmMatchesOriginal, false);
  assert.deepEqual(audit.provenance.patches.map(patch => patch.file), ['patches/0001-closed-loop-temporal-reference.patch']);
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
