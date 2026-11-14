// Play it: the pending ROM runs in the site's own player, in its local mode
// (play/index.html?local=1), exactly as the upload page runs a game before sending it. The bytes
// come from the signed-in admin API and are handed to the frame by postMessage, so a pending ROM
// never has a public address. Nothing is saved or counted in local mode.
import { PLAYER_MESSAGE_TAG } from '../assets/js/contract.js';
import { el } from '../assets/js/dom.js';
import { request } from './api.js';
import { setStatus } from './ui.js';

const PLAYER_SRC = '../play/index.html?local=1';

/** Loads the ROM, then (re)opens the player in `stage` and sends it the game. */
export async function playInPlayer(rec, stage, button) {
  button.disabled = true;
  setStatus('Loading the ROM…', 'busy');
  let rom;
  try {
    rom = await request(`submissions/${encodeURIComponent(rec.id)}/rom`, { as: 'arrayBuffer' });
  } catch (err) {
    setStatus(`Could not load the ROM: ${err.message}`, 'bad');
    button.disabled = false;
    return;
  }
  const frame = el('iframe', { title: `${rec.title} in the Brew Retro player`, allow: 'fullscreen; gamepad; autoplay' });
  frame.addEventListener('load', () => {
    frame.contentWindow.postMessage({ target: PLAYER_MESSAGE_TAG, type: 'load-rom', rom, title: rec.title }, location.origin, [rom]);
    setStatus('The game is in the player: press Play on it to start.', 'ok');
  }, { once: true });
  frame.src = PLAYER_SRC;
  stage.replaceChildren(el('div', { class: 'device' }, frame));
  button.textContent = 'Restart';
  button.disabled = false;
}
