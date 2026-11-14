/*
 * Local ROM mode, play/index.html?local=1 (SPEC-V1-UPLOAD.md "Player local
 * ROM mode"): the upload page sends a ROM with `load-rom` and grabs the
 * current frame as a cover with `capture`. Nothing is saved or counted.
 */
import { LOCAL_TITLE_MAX_LENGTH, LOCAL_TITLE_FALLBACK } from './config.js';
import { onCommand, reply } from './parent.js';
import { canvas, setPlayButton, hideLibraryLink } from './ui.js';
import { openLocalGame, hasFrame, failEngine } from './session.js';

function cleanTitle(raw) {
  const title = String(raw == null ? '' : raw).replace(/\s+/g, ' ').trim().slice(0, LOCAL_TITLE_MAX_LENGTH);
  return title || LOCAL_TITLE_FALLBACK;
}

/** Reply with a PNG of the native 160x144 frame (the canvas is never scaled), or `not-running`. */
function capture() {
  const notRunning = () => reply('error', { code: 'not-running' });
  if (!hasFrame()) return notRunning();
  canvas.toBlob((blob) => {
    if (!blob) return notRunning();
    blob.arrayBuffer().then((png) => reply('capture', { png }, [png]), notRunning);
  }, 'image/png');
}

function onParentCommand(d) {
  if (d.type === 'load-rom') {
    if (!(d.rom instanceof ArrayBuffer) || !d.rom.byteLength) return;
    openLocalGame(d.rom, cleanTitle(d.title));
  } else if (d.type === 'capture') {
    capture();
  }
}

export function bootLocal() {
  // Listen before anything async, so the parent can send the ROM as soon as
  // this frame's load event fires.
  onCommand(onParentCommand);
  hideLibraryLink();
  setPlayButton('Waiting for a game…', false);
  if (typeof WebAssembly !== 'object') failEngine();
}
