// Capture mono speech at 16 kHz independently of the hardware's sample rate.
// Integration over input samples avoids throwing away two out of every three
// microphone samples on the usual 48 kHz devices.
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
