// Pure helpers for the page. No DOM access, so Node can unit-test them (see lib.test.mjs). client.js uses them via window.MacrdLib.
(function (root) {
  const clamp01 = (v) => Math.min(1, Math.max(0, v));

  // Where a vw x vh video is drawn inside element rect `el` ({left, top, width, height}) with object-fit: contain.
  function fitRect(el, vw, vh) {
    const s = Math.min(el.width / vw, el.height / vh), w = vw * s, h = vh * s;
    return { x: el.left + (el.width - w) / 2, y: el.top + (el.height - h) / 2, w, h };
  }

  // Page coordinates -> 0..1 position on the remote screen (clamped to the picture).
  function normPoint(content, cx, cy) {
    return { x: clamp01((cx - content.x) / content.w), y: clamp01((cy - content.y) / content.h) };
  }

  // Next option in a list, wrapping around. An unknown current value starts from the first option.
  function nextInCycle(list, cur) {
    const i = list.indexOf(cur);
    return list[(i + 1) % list.length];
  }

  // A saved setting if it is one of the allowed values, otherwise the fallback.
  function pickStored(value, list, fallback) {
    return list.includes(value) ? value : fallback;
  }

  const label = (prefix, v) => `${prefix}: ${v[0].toUpperCase()}${v.slice(1)}`;

  // The "sound" line of the Stats readout from WebRTC inbound-rtp audio stats.
  // a: stats entry; prevEnergy: totalAudioEnergy one second earlier (or null); paused: audio element is blocked.
  function soundLine(a, prevEnergy, paused) {
    const lost = a.packetsLost || 0, received = a.packetsReceived || 0, total = received + lost;
    const concealed = a.totalSamplesReceived ? Math.round(((a.concealedSamples || 0) / a.totalSamplesReceived) * 100) : 0;
    const energy = a.totalAudioEnergy ?? 0;
    const noise = prevEnergy !== null && energy > prevEnergy ? ' ♪' : ' silent';
    return `sound ${received} pkts, lost ${total ? ((lost / total) * 100).toFixed(1) : 0}%, jitter ${Math.round((a.jitter || 0) * 1000)} ms, concealed ${concealed}%` +
      `${paused ? ' (blocked: tap the page)' : ''}${noise}`;
  }

  // Short message for the clipboard notice.
  function clipNotice(kind) {
    return { copied: 'Copied from the Mac.', 'too-large': 'That text is too large to copy (limit 200 KB).', empty: 'Nothing was copied on the Mac.', timeout: 'The Mac did not answer in time.',
      blocked: 'Allow pasting when iOS asks, or press Cmd+V on a keyboard.' }[kind] || 'Clipboard error.';
  }

  // Modifier keys. A keyboard event says which modifiers are down (metaKey, shiftKey, ...), but iPadOS does not always deliver a
  // separate key-down for the modifier itself. So before each ordinary key the page compares what the event says with what the Mac
  // has been told, and sends the difference. Returns [[code, 1 (press) | 0 (release)], ...].
  //   e: the event; held: modifier codes pressed on the Mac so far; sticky: codes latched with the on-screen buttons
  const MODS = [['metaKey', 'MetaLeft', 'MetaRight'], ['shiftKey', 'ShiftLeft', 'ShiftRight'], ['altKey', 'AltLeft', 'AltRight'], ['ctrlKey', 'ControlLeft', 'ControlRight']];
  function modifierChanges(e, held, sticky) {
    const out = [];
    for (const [prop, left, right] of MODS) {
      const isDown = held.has(left) || held.has(right), latched = sticky.has(left) || sticky.has(right);
      const want = !!e[prop] || latched;
      if (want && !isDown) out.push([left, 1]);
      else if (!want && isDown) { if (held.has(left)) out.push([left, 0]); if (held.has(right)) out.push([right, 0]); }
    }
    return out;
  }
  const isModifier = (code) => /^(Shift|Control|Alt|Meta)(Left|Right)$/.test(code);

  const api = { clamp01, fitRect, normPoint, nextInCycle, pickStored, label, soundLine, clipNotice, modifierChanges, isModifier };
  root.MacrdLib = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
