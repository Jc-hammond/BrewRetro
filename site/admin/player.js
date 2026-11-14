// The handheld on the review desk: the site's own player in its local mode
// (play/index.html?local=1), exactly as the upload page runs a game before sending it. The ROM
// comes from the signed-in admin API and is handed to the frame by postMessage, so a pending ROM
// never has a public address. The player waits for its Play button, so nothing starts (or makes
// a sound) by itself. Nothing is saved or counted in local mode.
import { PLAYER_MESSAGE_TAG } from '../assets/js/contract.js';
import { bringIntoView, el } from '../assets/js/dom.js';
import { request } from './api.js';

const PLAYER_SRC = '../play/index.html?local=1';
// The player's own screen says "Play" once the ROM is in, so the note under it only covers
// loading, failures and the keys.
const KEYS_NOTE = 'Click the game to play with your keyboard: arrows, X for A, Z for B, Enter for Start. Esc pauses.';

/** Returns { node, focus } for submission `rec`; the game loads straight away. */
export function handheld(rec) {
  const device = el('div', { class: 'device desk-device' });
  const note = el('p', { class: 'desk-note', 'aria-live': 'polite' });
  const retry = el('button', { type: 'button', class: 'btn btn-small', hidden: true }, 'Try again');
  let frame = null;
  let generation = 0; // a newer load wins over an older one still in flight

  async function load() {
    const mine = ++generation;
    retry.hidden = true;
    note.textContent = 'Loading the game…';
    frame = el('iframe', { title: `${rec.title || 'The game'} in the Brew Retro player`, allow: 'fullscreen; gamepad; autoplay' });
    const frameLoaded = new Promise((resolve) => frame.addEventListener('load', resolve, { once: true }));
    frame.src = PLAYER_SRC;
    device.replaceChildren(frame);
    let rom;
    try {
      [rom] = await Promise.all([request(`submissions/${encodeURIComponent(rec.id)}/rom`, { as: 'arrayBuffer' }), frameLoaded]);
    } catch (err) {
      if (mine !== generation) return;
      note.textContent = `Couldn’t load the ROM: ${err.message}`;
      retry.hidden = false;
      return;
    }
    if (mine !== generation) return;
    frame.contentWindow.postMessage({ target: PLAYER_MESSAGE_TAG, type: 'load-rom', rom, title: rec.title }, location.origin, [rom]);
    note.textContent = '';
  }

  // A game that starts gets the whole handheld on screen, above the decision bar.
  const onMessage = (e) => {
    if (!device.isConnected) { window.removeEventListener('message', onMessage); return; }
    if (!frame || e.source !== frame.contentWindow || e.origin !== location.origin) return;
    if (e.data && e.data.source === PLAYER_MESSAGE_TAG && e.data.type === 'started') bringIntoView(device);
  };
  window.addEventListener('message', onMessage);
  retry.addEventListener('click', load);
  load();
  return {
    node: el('div', { class: 'desk-player' }, device,
      el('div', { class: 'desk-player-foot' }, note, retry, el('p', { class: 'desk-note desk-keys' }, KEYS_NOTE))),
    /** Give the keyboard to the game (P on the desk). */
    focus() { if (frame) frame.focus(); },
  };
}
