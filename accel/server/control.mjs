// Turns a message from the page's control channel into a plain command object. No side effects: Session decides what to do.
//   stats   {lossPct, freezes}     receive-side health, once a second
//   key                            ask for a keyframe
//   quality {value}                low | auto | sharp | max   (validated by the caller against QUALITIES)
//   screen  {value}                normal | large | larger | largest
//   mic     {on}                   start or stop playing the iPad microphone into the virtual device
//   fps     {value}                frame rate limit, clamped to 5..maxFps
//   clip    {text}                 iPad clipboard text to put on the Mac clipboard (text is null when it is not a string or too large)
//   copy    {id}                   the Mac is copying: send its clipboard text back, tagged with this id
//   input   {raw}                  anything else that parsed as JSON: a click/key/scroll, sanitised later (input.mjs)
// Text that is not JSON gives null.
import { CLIP_MAX_BYTES } from './clipboard.mjs';
export function parseControl(message, { maxFps = 60 } = {}) {
  const raw = typeof message === 'string' ? message : message?.toString?.();
  let o; try { o = JSON.parse(raw); } catch { return null; }
  switch (o?.t) {
    case 'stats': return { kind: 'stats', lossPct: +o.lossPct || 0, freezes: +o.freezes || 0 };
    case 'key': return { kind: 'key' };
    case 'q': return { kind: 'quality', value: o.v };
    case 'screen': return { kind: 'screen', value: o.v };
    case 'mic': return { kind: 'mic', on: !!o.v };
    case 'fps': return { kind: 'fps', value: Math.max(5, Math.min(maxFps, +o.v || maxFps)) };
    case 'clip': return { kind: 'clip', text: typeof o.s === 'string' && Buffer.byteLength(o.s) <= CLIP_MAX_BYTES ? o.s : null };
    case 'copy': return { kind: 'copy', id: Number.isSafeInteger(o.id) ? o.id : 0 };
    default: return { kind: 'input', raw };
  }
}
