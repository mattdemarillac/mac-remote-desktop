// Command lines and stdin commands for the macrd-host helper. Pure functions: Session runs the processes.
import { REFINE, SCREEN_WIDTHS } from './abr.mjs';

// own-property lookups, so names like "__proto__" or "toString" are never accepted
export const isScreenSize = (v) => typeof v === 'string' && Object.hasOwn(SCREEN_WIDTHS, v);

export function captureArgs(cfg, { bitrate, width, screen, quality }) {
  const a = ['capture', '--fps', cfg.fps, '--bitrate', bitrate, '--max-width', width, '--cursor', cfg.localCursor ? 0 : 1,
    '--screen-width', SCREEN_WIDTHS[screen], '--refine', REFINE[quality], '--audio', cfg.audio ? 1 : 0];
  if (cfg.display) a.push('--display', cfg.display);
  return a.map(String);
}
export const inputArgs = (cfg) => ['input', ...(cfg.display ? ['--display', cfg.display] : [])];
export const guardArgs = () => ['clip-guard'];
export const micArgs = (cfg) => ['audio-out', '--device', cfg.micDevice];

// stdin lines that retune a running capture when the quality preset changes
export const qualityCommands = (abr, quality) => [`bitrate ${abr.bitrate}`, `width ${abr.width}`, `refine ${REFINE[quality]}`];
