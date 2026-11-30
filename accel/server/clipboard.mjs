// Text clipboard between the iPad and the Mac, using the Mac's own pbpaste / pbcopy. Process creation is injected,
// so everything here is unit-tested with fakes and never touches a real clipboard.
export const CLIP_MAX_BYTES = 200_000;  // one data-channel message; larger text is refused, not truncated

// Current text on the Mac clipboard ('' when it holds no text or the tool fails).
export function readClipboard(execFile, bin) {
  return new Promise((resolve) => {
    execFile(bin, [], { timeout: 3000, maxBuffer: 4 * CLIP_MAX_BYTES, encoding: 'utf8', env: { ...process.env, LANG: 'en_US.UTF-8' } },
      (err, out) => resolve(err ? '' : String(out ?? '')));
  });
}

// Replace the Mac clipboard text. Resolves true when pbcopy finished cleanly.
export function writeClipboard(spawn, bin, text) {
  return new Promise((resolve) => {
    let child;
    try { child = spawn(bin, [], { stdio: ['pipe', 'ignore', 'ignore'], env: { ...process.env, LANG: 'en_US.UTF-8' } }); } catch { return resolve(false); }
    child.on('error', () => resolve(false));
    child.on('exit', (code) => resolve(code === 0));
    child.stdin.on('error', () => {});
    child.stdin.end(text, 'utf8');
  });
}

// After a copy shortcut was pressed on the Mac: wait until the clipboard text differs from `before` (the app has
// copied), up to timeoutMs, then return the clipboard text. If it never changes (the same text was copied again) the
// current text is returned after the timeout.
export async function waitForCopy({ read, before, timeoutMs = 1000, intervalMs = 60, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
  let text = before;
  for (let waited = 0; waited <= timeoutMs; waited += intervalMs) {
    await sleep(intervalMs);
    text = await read();
    if (text !== before) return text;
  }
  return text;
}
