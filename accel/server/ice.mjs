// ICE servers for the browser and for the server's own WebRTC stack.
// Returns [browserIceServers, serverIceStrings]. Cloudflare TURN credentials are minted per session.
export async function buildIceServers(cfg, { fetchImpl = fetch, log = () => {} } = {}) {
  const browser = cfg.stun.length ? [{ urls: cfg.stun }] : [];  // an entry with no URLs makes RTCPeerConnection throw
  const server = [...cfg.stun];
  const add = (urls, username, credential) => {
    browser.push({ urls, username, credential });
    for (const u of urls) {
      const m = /^(turns?):(.+)$/.exec(u);
      if (m) server.push(`${m[1]}:${encodeURIComponent(username)}:${encodeURIComponent(credential)}@${m[2]}`);
    }
  };
  if (cfg.cfTurnKey && cfg.cfTurnToken) {
    try {
      const r = await fetchImpl(`https://rtc.live.cloudflare.com/v1/turn/keys/${cfg.cfTurnKey}/credentials/generate-ice-servers`, {
        method: 'POST', signal: AbortSignal.timeout(4000),
        headers: { Authorization: `Bearer ${cfg.cfTurnToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ ttl: 3600 }),
      });
      const j = await r.json();
      for (const s of j.iceServers ?? []) {
        const urls = (Array.isArray(s.urls) ? s.urls : [s.urls]);
        if (s.username) add(urls.filter((u) => u.startsWith('turn')), s.username, s.credential);
      }
    } catch (e) { log('cloudflare TURN failed:', e.message); }
  } else if (cfg.turnUrls) add(cfg.turnUrls.split(','), cfg.turnUser, cfg.turnCred);
  return [browser, server];
}

