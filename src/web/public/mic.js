// Batch small render quanta into 40 ms mono packets. The mic is never routed to output.
class Mic extends AudioWorkletProcessor {
  constructor() {
    super();
    this.frame = new Float32Array(Math.round(sampleRate * .04));
    this.offset = 0;
  }
  process(inputs) {
    const input = inputs[0][0];
    if (input) for (const value of input) {
      this.frame[this.offset++] = value;
      if (this.offset === this.frame.length) {
        this.port.postMessage(this.frame);
        this.offset = 0;
      }
    }
    return true;
  }
}
registerProcessor('mic', Mic);
