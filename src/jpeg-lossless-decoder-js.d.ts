declare module "jpeg-lossless-decoder-js" {
  export class Decoder {
    constructor(buffer?: ArrayBufferLike | null, numBytes?: number);
    decode(
      buffer: ArrayBufferLike,
      offset?: number,
      length?: number,
      numBytes?: number
    ): Uint8Array | Uint16Array;
    decompress(
      buffer: ArrayBufferLike,
      offset?: number,
      length?: number
    ): ArrayBuffer;
  }
}
