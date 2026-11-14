// Step 2 of upload.html, Play: the game runs in the player (play/index.html?local=1, sent the
// ROM by postMessage), and Print turns the current frame into the cover. The box is the handheld's
// shape, so the player draws the handheld: what the visitor holds on the game page, and on a
// phone the on-screen buttons needed to play at all. On a phone held sideways the box is wide
// instead (site.css) and the player shows its screen layout, as on the game page.
import { PLAYER_MESSAGE_TAG } from './contract.js';
import { bringIntoView } from './dom.js';
import { checkCoverPng } from './romcheck.js';
import { applyShell } from './shell.js';

const PLAYER_SRC = 'play/index.html?local=1';
const CAPTURE_TIMEOUT_MS = 4000;

const $ = (id) => document.getElementById(id);
const device = $('capture-device');
const coverStatus = $('cover-status');
const captureButton = $('capture-button');
const captureLabel = $('capture-label');
const proof = $('proof');
const proofImage = $('proof-image');
let playerFrame = $('player');

let game = null; // { bytes, title }: what the player runs
let cover = null; // { bytes: Uint8Array, url: blob URL }
let playerLoaded = false;
let capturePending = false;
let captureTimer = 0;
let onCover = () => {};

export const currentCover = () => cover;

function onPlayerLoad() {
  playerLoaded = true;
  sendRomToPlayer();
}

function ensurePlayer() {
  if (playerFrame.getAttribute('src')) return;
  playerLoaded = false;
  playerFrame.addEventListener('load', onPlayerLoad);
  playerFrame.src = PLAYER_SRC;
}

/** Replace the iframe with a blank one: stops the game, its audio and its timers. */
export function stopPlayer() {
  const fresh = playerFrame.cloneNode(false);
  fresh.removeAttribute('src');
  playerFrame.replaceWith(fresh);
  playerFrame = fresh;
  playerLoaded = false;
}

/** (Re)load the game in the player: it shows its Play screen again, silent until pressed. */
function sendRomToPlayer() {
  if (!playerLoaded || !game || !playerFrame.contentWindow) return;
  // Transfer a copy; the original bytes are kept for the upload.
  const copy = game.bytes.slice().buffer;
  playerFrame.contentWindow.postMessage(
    { target: PLAYER_MESSAGE_TAG, type: 'load-rom', rom: copy, title: game.title }, location.origin, [copy]);
}

/** Leaving the step: put the game back on its Play screen, so it is not heard from elsewhere. */
export const quietPlayer = sendRomToPlayer;

/** Load this ROM into the player, dropping any earlier cover. */
export function showRomInPlayer(bytes, title) {
  game = { bytes, title };
  resetCover();
  ensurePlayer();
  sendRomToPlayer();
}

export function setCoverStatus(text, bad = false) {
  coverStatus.textContent = text;
  coverStatus.classList.toggle('is-bad', bad);
}

function clearCaptureWait() {
  capturePending = false;
  clearTimeout(captureTimer);
  captureButton.removeAttribute('aria-disabled');
}

function requestCapture() {
  if (capturePending) return;
  if (!playerLoaded || !playerFrame.contentWindow) {
    setCoverStatus('The player is still loading. Try again in a moment.', true);
    return;
  }
  capturePending = true;
  // aria-disabled rather than disabled, so keyboard focus stays on the button.
  captureButton.setAttribute('aria-disabled', 'true');
  setCoverStatus('Printing…');
  captureTimer = setTimeout(() => {
    clearCaptureWait();
    setCoverStatus('The player did not answer. Make sure the game is running, then try again.', true);
  }, CAPTURE_TIMEOUT_MS);
  playerFrame.contentWindow.postMessage({ target: PLAYER_MESSAGE_TAG, type: 'capture' }, location.origin);
}

function onPlayerMessage(e) {
  if (!playerFrame || e.source !== playerFrame.contentWindow || e.origin !== location.origin) return;
  const d = e.data;
  if (!d || d.source !== PLAYER_MESSAGE_TAG) return;
  if (d.type === 'shell' && typeof d.shell === 'string') {
    // The handheld's own colour picker re-tints the page too (it also writes the storage key).
    applyShell(d.shell);
  } else if (d.type === 'started') {
    // Print sits right under the game: bring both onto the screen.
    bringIntoView(device);
  } else if (d.type === 'capture' && capturePending) {
    clearCaptureWait();
    if (!(d.png instanceof ArrayBuffer)) {
      setCoverStatus('That print did not work. Try again.', true);
      return;
    }
    const bytes = new Uint8Array(d.png);
    const check = checkCoverPng(bytes);
    if (!check.ok) {
      setCoverStatus(check.errors.map((x) => x.message).join(' '), true);
      return;
    }
    setCover(bytes);
  } else if (d.type === 'error' && d.code === 'not-running' && capturePending) {
    clearCaptureWait();
    setCoverStatus('Start the game first: press Play on the handheld, then Print the screen you like.', true);
  }
}

/** A brief flash over the handheld, like a shutter. CSS leaves it out under reduced motion. */
function flash() {
  device.classList.remove('is-flash');
  void device.offsetWidth;
  device.classList.add('is-flash');
}

function setCover(bytes) {
  if (cover) URL.revokeObjectURL(cover.url);
  const url = URL.createObjectURL(new Blob([bytes], { type: 'image/png' }));
  cover = { bytes, url };
  proofImage.src = url;
  proof.hidden = false;
  captureLabel.textContent = 'Print again';
  flash();
  setCoverStatus('Printed. This frame is on the label now.');
  onCover(cover);
}

function resetCover() {
  clearCaptureWait();
  if (cover) URL.revokeObjectURL(cover.url);
  cover = null;
  proofImage.removeAttribute('src');
  proof.hidden = true;
  captureLabel.textContent = 'Print this screen';
  setCoverStatus('');
}

/** `callback(cover)` runs each time a frame is printed. */
export function initCoverStep(callback) {
  onCover = callback;
  captureButton.addEventListener('click', requestCapture);
  device.addEventListener('animationend', () => device.classList.remove('is-flash'));
  window.addEventListener('message', onPlayerMessage);
}

export function focusCapture() {
  captureButton.focus();
}

export function resetCoverStep() {
  resetCover();
  game = null;
}
