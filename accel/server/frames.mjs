// Parses what macrd-host writes on stdout: [u32 BE len][u8 flags][u64 BE capture microseconds][payload].
// flags bit0 = key frame, bit1 = audio (Opus packet instead of an H.264 access unit).
export class FrameReader {
  constructor(onFrame) { this.buf = Buffer.alloc(0); this.onFrame = onFrame; }
  push(chunk) {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    for (;;) {
      if (this.buf.length < 4) return;
      const len = this.buf.readUInt32BE(0);
      if (this.buf.length < 4 + len) return;
      const key = (this.buf[4] & 1) === 1;
      const us = Number(this.buf.readBigUInt64BE(5));
      this.onFrame(this.buf.subarray(13, 4 + len), key, us, (this.buf[4] & 2) === 2);
      this.buf = this.buf.subarray(4 + len);
    }
  }
}
