// Pull the Opus payload out of an RTP packet (RFC 3550). Returns null for anything that is not a plain Opus packet.
export function opusPayload(m, payloadType = 111) {
  if (!Buffer.isBuffer(m) || m.length < 13) return null;
  if ((m[0] >> 6) !== 2 || (m[1] & 0x7f) !== payloadType) return null;
  let off = 12 + (m[0] & 0x0f) * 4;                                   // fixed header + CSRC list
  if (m[0] & 0x10) { if (m.length < off + 4) return null; off += 4 + m.readUInt16BE(off + 2) * 4; }  // header extension
  let end = m.length;
  if (m[0] & 0x20) end -= m[m.length - 1];                            // padding
  if (end <= off || end - off > 1500) return null;
  return m.subarray(off, end);
}

// True when sequence number `seq` is older than (or equal to) `last` (16-bit wrap-around aware).
export const isLate = (seq, last) => { if (last < 0) return false; const d = (seq - last) & 0xffff; return d === 0 || d >= 0x8000; };
