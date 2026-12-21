/**
 * Microphone capture on the audio thread: the context's native rate in,
 * PCM16 little-endian mono at `targetSampleRate` out, one `ArrayBuffer`
 * message per 100 ms. Plain JavaScript: an AudioWorklet module is loaded by
 * URL and cannot be bundled with the app.
 */
class PcmCaptureProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const targetRate = options.processorOptions.targetSampleRate;
    // Input samples per output sample. Rarely whole (44.1 kHz → 16 kHz is
    // 2.75625), so what is left of a sample carries over to the next one,
    // across blocks: dropping it would speed the voice up.
    this.step = sampleRate / targetRate;
    this.room = this.step;
    this.sum = 0;
    this.chunk = new Int16Array(targetRate / 10);
    this.filled = 0;
  }

  /** Each output sample is the average of the input it covers. */
  process(inputs) {
    const channel = inputs[0]?.[0];
    if (!channel) return true;
    for (const sample of channel) {
      let left = 1;
      while (left >= this.room) {
        this.emit((this.sum + sample * this.room) / this.step);
        left -= this.room;
        this.room = this.step;
        this.sum = 0;
      }
      this.sum += sample * left;
      this.room -= left;
    }
    return true;
  }

  emit(value) {
    const v = Math.max(-1, Math.min(1, value));
    this.chunk[this.filled++] = Math.round(v < 0 ? v * 0x8000 : v * 0x7fff);
    if (this.filled < this.chunk.length) return;
    const { buffer } = this.chunk;
    this.chunk = new Int16Array(this.chunk.length);
    this.filled = 0;
    this.port.postMessage(buffer, [buffer]);
  }
}

registerProcessor("pcm-capture", PcmCaptureProcessor);
