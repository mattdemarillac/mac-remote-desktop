// Line editing for the hidden password prompt. Pure: users.mjs feeds it what the terminal delivers.
// Returns { text, done, cancelled }: Enter finishes, Ctrl-C cancels, Backspace/Delete removes the last character.
export function typeInto(text, chars) {
  for (const c of chars) {
    if (c === '\r' || c === '\n') return { text, done: true, cancelled: false };
    if (c === '\u0003') return { text, done: false, cancelled: true };
    if (c === '\u007f' || c === '\b') text = text.slice(0, -1); else text += c;
  }
  return { text, done: false, cancelled: false };
}
