import OpusScript from 'opusscript';

// opusscript 0.1.1 stores each PCM byte in a Uint16, but passes element counts
// to malloc and uses the returned byte addresses as Uint16Array indices.
// Correct both units so concurrent codecs cannot overwrite each other's state.
export class OpusCodec extends OpusScript {
  declare private inPCM: Uint16Array;
  declare private outPCM: Uint16Array;
  declare private inPCMPointer: number;
  declare private outPCMPointer: number;
  declare private inputBytes: number;
  declare private outputBytes: number;

  // The base constructor assigns these lengths before allocating its buffers.
  private set inPCMLength(count: number) { this.inputBytes = count * Uint16Array.BYTES_PER_ELEMENT; }
  private get inPCMLength() { return this.inputBytes; }
  // A packet can decode to 120 ms, twice the wrapper's 60 ms frame size.
  private set outPCMLength(count: number) { this.outputBytes = 2 * count * Uint16Array.BYTES_PER_ELEMENT; }
  private get outPCMLength() { return this.outputBytes; }

  constructor(...args: ConstructorParameters<typeof OpusScript>) {
    super(...args);
    this.inPCM = new Uint16Array(this.inPCM.buffer, this.inPCMPointer, this.inputBytes / 2);
    this.outPCM = new Uint16Array(this.outPCM.buffer, this.outPCMPointer, this.outputBytes / 2);
  }
}
