// Sound and microphone helpers. Pure: no sockets, no processes.
import { opusPayload, isLate } from './rtp.mjs';

// RTP timestamps for Opus packets sent to the page. Packets are 20 ms (960 samples at 48 kHz) each and the capture delivers
// them in bursts, so stamping with the clock made them look out of order. Stamp in exact 960 steps; re-anchor to the capture
// clock at the start and after a gap of more than 200 ms.
export class AudioClock {
  constructor() { this.next = undefined; this.lastUs = 0; }
  reset() { this.next = undefined; }
  stamp(us) {
    if (this.next === undefined || us - this.lastUs > 200_000) this.next = Math.floor((us * 48) / 1000) >>> 0;
    this.lastUs = us;
    const t = this.next;
    this.next = (this.next + 960) >>> 0;
    return t;
  }
}

// One RTP packet of the iPad microphone -> the bytes for the audio helper's stdin ([u16 length][opus]) and its sequence
// number, or null when it should be dropped (not Opus, malformed, or older than / equal to the last one accepted).
export function micFrame(rtp, lastSeq) {
  const opus = opusPayload(rtp);
  if (!opus) return null;
  const seq = rtp.readUInt16BE(2);
  if (isLate(seq, lastSeq)) return null;
  return { seq, frame: Buffer.concat([Buffer.from([opus.length >> 8, opus.length & 0xff]), opus]) };
}
