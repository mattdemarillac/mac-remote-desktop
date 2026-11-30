// Adaptive bitrate + resolution controller (AIMD with a resolution ladder).
// Pure logic: feed it one sample per second, apply what it returns. No I/O, so it is unit-tested.
//
// sample: { lossPct, rttMs, freezes }   lossPct = packets lost / expected over the window (client view)
//                                       rttMs   = ICE round trip time (server view)
//                                       freezes = frames the client had to drop/skip in the window
// result: { bitrate, width, keyframe, congested }

const DEFAULT_LADDER = [  // [min bitrate that justifies this width, width px]
  [0, 640],
  [900_000, 960],
  [1_800_000, 1280],
  [3_500_000, 1600],
  [5_500_000, 1920],
];

export class Abr {
  constructor({ min = 350_000, max = 8_000_000, start = 3_000_000, ladder = DEFAULT_LADDER, maxWidth = 1920 } = {}) {
    this.min = min; this.max = max; this.bitrate = start;
    this.ladder = ladder.filter(([, w]) => w <= maxWidth);
    this.width = this.#widthFor(start);
    this.baseRtt = null;
    this.clean = 0;           // consecutive clean seconds
    this.cooldown = 0;        // seconds to wait after a cut before probing up again
    this.upHold = 0;          // seconds the bitrate has justified a larger width
  }

  #widthFor(bitrate) {
    let w = this.ladder[0][1];
    for (const [b, px] of this.ladder) if (bitrate >= b) w = px;
    return w;
  }

  update({ lossPct = 0, rttMs = null, freezes = 0 }) {
    if (rttMs != null && rttMs > 0) {
      // Track the quietest RTT seen; let it creep up so a route change does not read as congestion forever.
      this.baseRtt = this.baseRtt == null ? rttMs : Math.min(this.baseRtt * 1.01 + 0.1, rttMs);
    }
    const queueing = rttMs != null && this.baseRtt != null && rttMs > this.baseRtt * 1.6 + 40;
    const lossy = lossPct >= 2;
    const congested = lossy || queueing || freezes >= 3;
    let keyframe = false;

    if (congested) {
      const factor = lossPct >= 10 ? 0.5 : 0.72;
      this.bitrate = Math.max(this.min, Math.round(this.bitrate * factor));
      this.clean = 0;
      this.cooldown = lossPct >= 10 ? 6 : 3;
      keyframe = lossPct > 0 || freezes > 0;  // damaged reference frames: resync the decoder
    } else if (this.cooldown > 0) {
      this.cooldown--;
    } else if (++this.clean >= 3) {
      // Gentle multiplicative probe that backs off sooner the closer we are to the ceiling.
      const room = 1 - this.bitrate / this.max;
      this.bitrate = Math.min(this.max, Math.round(this.bitrate * (1 + 0.04 + 0.08 * room)));
    }

    const want = this.#widthFor(this.bitrate);
    if (want < this.width) { this.width = want; this.upHold = 0; keyframe = true; }
    else if (want > this.width) {
      // Only grow once the higher bitrate has held for 8 s, and with 15% headroom, to avoid flapping.
      const justified = this.#widthFor(this.bitrate / 1.15) >= want;
      this.upHold = justified ? this.upHold + 1 : 0;
      if (this.upHold >= 8) { this.width = want; this.upHold = 0; keyframe = true; }
    } else this.upHold = 0;

    return { bitrate: this.bitrate, width: this.width, keyframe, congested };
  }
}

// Quality presets. "low" is for flaky wifi (small, steady, fast to recover). "auto" keeps the configured limits (cheapest on data). "sharp" and "max" trade bandwidth for
// readable text: a higher resolution ceiling and a higher bitrate range. They still adapt down when the link struggles.
export const PRESETS = {
  low: { min: 250_000, start: 800_000, max: 2_500_000, maxWidth: 1280,
    ladder: [[0, 640], [600_000, 960], [1_400_000, 1280]] },
  sharp: { min: 2_500_000, start: 8_000_000, max: 16_000_000, maxWidth: 2560,
    ladder: [[0, 960], [1_500_000, 1280], [3_000_000, 1600], [6_000_000, 1920], [9_000_000, 2560]] },
  max: { min: 4_000_000, start: 14_000_000, max: 30_000_000, maxWidth: 2560,
    ladder: [[0, 1280], [3_000_000, 1600], [6_000_000, 1920], [10_000_000, 2560]] },
};
export const PRESET_PEAK_BITRATE = Math.max(...Object.values(PRESETS).map((p) => p.max));
export const QUALITIES = ['low', 'auto', 'sharp', 'max'];

export function abrFor(quality, base) {
  return new Abr(PRESETS[quality] || base);
}

// Bitrate for the one high-quality keyframe sent when the picture goes still (text turns crisp). Off on low and auto.
export const REFINE = { low: 0, auto: 0, sharp: 20_000_000, max: 40_000_000 };
export const SCREEN_WIDTHS = { normal: 0, large: 1600, larger: 1440, largest: 1280 };  // points the Mac screen looks like
