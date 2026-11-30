// Server settings from environment variables (defaults here are the documented ones in the README).
import path from 'node:path';

export function loadConfig(e = process.env, here = '.') {
  const env = (k, d) => e[k] ?? d;
  return {
    host: env('HOST', '127.0.0.1'),
    port: +env('PORT', 8090),
    publicUrl: env('PUBLIC_URL', 'http://localhost:8090').replace(/\/$/, ''),  // what the iPad opens; passkeys bind to its hostname
    dataDir: env('DATA_DIR', path.join(here, '../data')),
    hostBin: env('HOST_BIN', path.join(here, '../bin/macrd-host')),
    display: env('DISPLAY_ID', ''),
    fps: +env('FPS', 60),
    audio: env('AUDIO', '1') !== '0',                 // the Mac's sound to the iPad
    clipGuard: env('CLIP_GUARD', '1') !== '0',          // keep Handoff's Universal Clipboard from putting iPad content on the Mac clipboard
    pbcopy: env('PBCOPY', '/usr/bin/pbcopy'),         // clipboard tools (overridable for tests)
    pbpaste: env('PBPASTE', '/usr/bin/pbpaste'),
    micDevice: env('MIC_DEVICE', 'BlackHole'),        // virtual audio device the iPad microphone is played into
    maxWidth: +env('MAX_WIDTH', 1920),
    maxBitrate: +env('MAX_BITRATE', 8_000_000),
    startBitrate: +env('START_BITRATE', 3_000_000),
    localCursor: env('CURSOR', 'local') === 'local',
    stun: env('STUN_URLS', 'stun:stun.cloudflare.com:3478,stun:stun.l.google.com:19302').split(',').filter(Boolean),
    turnUrls: env('TURN_URLS', ''), turnUser: env('TURN_USERNAME', ''), turnCred: env('TURN_CREDENTIAL', ''),
    cfTurnKey: env('CF_TURN_KEY_ID', ''), cfTurnToken: env('CF_TURN_API_TOKEN', ''),
    portBegin: +env('ICE_PORT_BEGIN', 0), portEnd: +env('ICE_PORT_END', 0),
    base: env('BASE_PATH', '/fast'),
  };
}
