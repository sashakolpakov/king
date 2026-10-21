// Adapter for the original King/WLVC AudioProcessor from commit 1c438d82.
// This is stateful PCM processing (gate, compressor, limiter), not a bitstream
// encoder. Framing/quantization and resampling belong to the calling pipeline.
import { loadWlvcModule } from './wlvc-module.js';

export const KING_AUDIO_PROCESSOR = 'king-wlvc-audio-dsp-v1';

function configuration(options) {
  const sampleRate = options.sampleRate ?? 16000;
  const gateThreshold = options.gateThreshold ?? 0.01;
  const compressorThreshold = options.compressorThreshold ?? 0.5;
  if (!Number.isInteger(sampleRate) || sampleRate < 8000 || sampleRate > 96000) {
    throw new RangeError('King audio sample rate must be a whole number from 8000 to 96000.');
  }
  if (!Number.isFinite(gateThreshold) || gateThreshold < 0 || gateThreshold > 1) {
    throw new RangeError('King audio gate threshold must be between 0 and 1.');
  }
  if (!Number.isFinite(compressorThreshold) || compressorThreshold <= 0 || compressorThreshold > 1) {
    throw new RangeError('King audio compressor threshold must be greater than 0 and at most 1.');
  }
  return { sampleRate, gateThreshold, compressorThreshold };
}

function validatePcm(samples, channels, sampleRate) {
  if (!(samples instanceof Float32Array)) throw new TypeError('King audio requires Float32Array PCM.');
  if (samples.length % channels !== 0) throw new RangeError('Stereo PCM must contain complete left/right pairs.');
  if (samples.length > sampleRate * channels) throw new RangeError('King audio processes at most one second per block.');
  for (const sample of samples) {
    if (!Number.isFinite(sample) || sample < -1 || sample > 1) {
      throw new RangeError('King audio input must contain finite, normalized PCM samples.');
    }
  }
}

export class KingAudioProcessor {
  constructor(module, options = {}) {
    const config = configuration(options);
    if (typeof module?.AudioProcessor !== 'function') throw new Error('King AudioProcessor WASM binding is unavailable.');
    this.sampleRate = config.sampleRate;
    this.backend = KING_AUDIO_PROCESSOR;
    this.processor = new module.AudioProcessor(config.sampleRate, config.gateThreshold, config.compressorThreshold);
    this.monoScratch = new Float32Array(0);
  }

  get closed() { return this.processor === null; }

  requireOpen() {
    if (this.closed) throw new Error('King audio processor is closed.');
  }

  processBlock(samples) {
    this.processor.process(samples);
    for (const value of samples) {
      if (!Number.isFinite(value) || Math.abs(value) > 1) {
        this.processor.reset();
        throw new Error('King audio processor produced invalid PCM.');
      }
    }
  }

  // Mono capture is duplicated to the original stereo ABI, then returned as
  // mono. No reference to the scratch buffer or WASM heap escapes this call.
  processMono(samples) {
    this.requireOpen();
    validatePcm(samples, 1, this.sampleRate);
    if (samples.length === 0) return new Float32Array(0);
    if (this.monoScratch.length !== samples.length * 2) this.monoScratch = new Float32Array(samples.length * 2);
    for (let index = 0; index < samples.length; index += 1) {
      this.monoScratch[index * 2] = samples[index];
      this.monoScratch[index * 2 + 1] = samples[index];
    }
    this.processBlock(this.monoScratch);
    const output = new Float32Array(samples.length);
    for (let index = 0; index < output.length; index += 1) output[index] = this.monoScratch[index * 2];
    return output;
  }

  processInterleaved(samples) {
    this.requireOpen();
    validatePcm(samples, 2, this.sampleRate);
    const output = samples.slice();
    if (output.length) this.processBlock(output);
    return output;
  }

  reset() {
    this.requireOpen();
    this.processor.reset();
    this.monoScratch.fill(0);
  }

  close() {
    if (this.closed) return;
    const processor = this.processor;
    this.processor = null;
    this.monoScratch = new Float32Array(0);
    processor.delete();
  }
}

export async function createKingAudioProcessor(options = {}) {
  configuration(options); // Reject invalid settings before loading/allocating.
  const moduleLoader = options.moduleLoader ?? loadWlvcModule;
  if (typeof moduleLoader !== 'function') throw new TypeError('King audio moduleLoader must be a function.');
  return new KingAudioProcessor(await moduleLoader(), options);
}
