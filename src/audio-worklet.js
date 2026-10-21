// Protocol 3 captures the browser's 48 kHz Float32 audio unchanged for Opus.
// Older loaded pages retain the original PCM worklet protocol until reloaded.
class KingCapture extends AudioWorkletProcessor {
  constructor() {
    super();
    this.enabled = true;
    this.revision = 0;
    this.protocol = 1;
    this.clockEnabled = false;
    this.clockSamples = 0;
    this.ratio = sampleRate / 16000;
    this.remaining = this.ratio;
    this.sum = 0;
    this.position = 0;
    this.buffer = new ArrayBuffer(640 * 2);
    this.view = new DataView(this.buffer);
    this.port.onmessage = ({ data }) => {
      this.enabled = Boolean(data.enabled);
      this.revision = data.revision ?? 0;
      this.protocol = data.protocol ?? this.protocol;
      this.clockEnabled = data.clock ?? this.clockEnabled;
      this.position = 0; this.sum = 0; this.remaining = this.ratio;
      this.buffer = new ArrayBuffer(this.protocol === 3 ? 1920 * 4 : 1280);
      this.view = this.protocol === 3 ? new Float32Array(this.buffer) : new DataView(this.buffer);
    };
  }
  process(inputs, outputs) {
    for (const channel of outputs[0] || []) channel.fill(0);
    // Audio render callbacks keep capture/playout moving when a hidden page's
    // ordinary timers are clamped to one second or more by the browser.
    this.clockSamples += outputs[0]?.[0]?.length || 128;
    if (this.clockEnabled && this.clockSamples >= sampleRate * 0.04) {
      this.clockSamples %= sampleRate * 0.04;
      this.port.postMessage({ type: 'tick' });
    }
    const input = inputs[0]?.[0];
    if (!this.enabled || !input) return true;
    if (this.protocol === 3) {
      if (sampleRate !== 48000) throw new Error('Opus capture requires 48 kHz');
      for (let offset = 0; offset < input.length;) {
        const length = Math.min(1920 - this.position, input.length - offset);
        this.view.set(input.subarray(offset, offset + length), this.position);
        this.position += length; offset += length;
        if (this.position === 1920) {
          this.port.postMessage({ type: 'audio', format: 'float32', sampleRate: 48000, buffer: this.buffer, revision: this.revision }, [this.buffer]);
          this.buffer = new ArrayBuffer(1920 * 4); this.view = new Float32Array(this.buffer); this.position = 0;
        }
      }
      return true;
    }
    for (const sample of input) {
      let weight = 1;
      while (weight > 1e-8) {
        const used = Math.min(weight, this.remaining);
        this.sum += sample * used;
        this.remaining -= used; weight -= used;
        if (this.remaining < 1e-8) {
          const value = Math.max(-1, Math.min(1, this.sum / this.ratio));
          this.view.setInt16(this.position * 2, Math.round(value * 32767), true);
          this.position++; this.sum = 0; this.remaining = this.ratio;
          if (this.position === 640) {
            // A page opened before an update may fetch this worklet lazily.
            // Legacy clients receive the original bare-buffer wire format;
            // typed messages and render-clock ticks require an explicit opt-in.
            this.port.postMessage(this.protocol >= 2 ? { type: 'audio', buffer: this.buffer, revision: this.revision } : this.buffer, [this.buffer]);
            this.buffer = new ArrayBuffer(1280);
            this.view = new DataView(this.buffer);
            this.position = 0;
          }
        }
      }
    }
    return true;
  }
}

registerProcessor('king-capture', KingCapture);
