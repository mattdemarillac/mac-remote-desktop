// Whitelist + normalise client input before it reaches the OS. The client is only trusted as far as
// "an authenticated user who may drive this Mac"; it must not be able to feed arbitrary bytes to the helper.
const num = (v, lo, hi) => (typeof v === 'number' && Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : null);
const KEY = /^[A-Za-z0-9]{1,16}$/;

export function sanitize(raw) {
  let o;
  try { o = typeof raw === 'string' ? JSON.parse(raw) : null; } catch { return null; }
  if (!o || typeof o !== 'object') return null;
  switch (o.t) {
    case 'm': { const x = num(o.x, 0, 1), y = num(o.y, 0, 1); return x == null || y == null ? null : { t: 'm', x, y }; }
    case 'd': case 'u': {
      const x = num(o.x, 0, 1), y = num(o.y, 0, 1), b = [0, 1, 2].includes(o.b) ? o.b : 0;
      return x == null || y == null ? null : { t: o.t, b, x, y };
    }
    case 's': { const dx = num(o.dx, -2000, 2000), dy = num(o.dy, -2000, 2000); return dx == null || dy == null ? null : { t: 's', dx, dy }; }
    case 'k': return typeof o.c === 'string' && KEY.test(o.c) ? { t: 'k', c: o.c, d: o.d === 0 ? 0 : 1 } : null;
    case 'c': return typeof o.s === 'string' && o.s.length > 0 && o.s.length <= 4096 ? { t: 'c', s: o.s } : null;
    default: return null;
  }
}
