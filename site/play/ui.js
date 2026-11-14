/*
 * The player's DOM: element references, the lifecycle state and the
 * presentational helpers the other modules share.
 *
 * UI state is expressed one way each: the lifecycle as #app[data-state]
 * (loading | ready | running | paused | error); independent flags as classes
 * on #app (touch, has-started, idle, is-muted, is-fullscreen); showing and
 * hiding single elements with the `hidden` attribute.
 */
import { BAR_IDLE_MS, SCREEN_WIDTH, SCREEN_HEIGHT, SITE_ROOT } from './config.js';

const $ = (id) => document.getElementById(id);

export const root = document.documentElement;
export const app = $('app');
export const viewport = $('viewport');
export const screenEl = $('screen');
export const cover = $('cover');
export const canvas = $('canvas');
export const startOverlay = $('startOverlay');
export const playBtn = $('playBtn');
export const pausedOverlay = $('pausedOverlay');
export const resumeBtn = $('resumeBtn');
export const pad = $('pad');
export const shellBtn = $('shellBtn');
export const picker = $('picker');
// The screen layout's bar and the device shell each have their own copy.
export const pauseBtns = [$('pauseBtn'), $('devPauseBtn')];
export const muteBtns = [$('muteBtn'), $('devMuteBtn')];

const fsBtns = [$('fsBtn'), $('devFsBtn')];
const bar = $('bar');
const errorOverlay = $('errorOverlay');
const playLabel = $('playLabel');
const gameTitle = $('gameTitle');
const errorTitle = $('errorTitle');
const errorText = $('errorText');
const statusEl = $('status');

/* ---- lifecycle state ---------------------------------------------------- */

/** loading | ready | running | paused | error */
export let state = 'loading';

export function setState(next) {
  state = next;
  app.dataset.state = next;
}

/* ---- text --------------------------------------------------------------- */

/** Tell screen readers what just happened. */
export function announce(text) {
  statusEl.textContent = text;
}

function setDocumentTitle(name) {
  document.title = name + ' · Chromatic Hub';
}

function setLabels(btns, label, title) {
  for (const b of btns) {
    b.setAttribute('aria-label', label);
    b.title = title;
  }
}

/* ---- start screen ------------------------------------------------------- */

export function showGameTitle(title) {
  setDocumentTitle(title);
  gameTitle.textContent = title;
  playBtn.setAttribute('aria-label', 'Play ' + title);
}

/** Show a catalog cover behind the Play control; a broken image just disappears. */
export function showCover(path, title) {
  cover.onerror = () => { cover.hidden = true; };
  cover.src = SITE_ROOT + path;
  cover.alt = title + ' cover';
  cover.hidden = false;
}

export function setPlayButton(label, enabled) {
  playBtn.disabled = !enabled;
  playLabel.textContent = label;
}

/** Swap the start screen for the running game. */
export function showStarted() {
  app.classList.add('has-started');
  startOverlay.hidden = true;
  cover.hidden = true;
  canvas.hidden = false;
  setPauseEnabled(true);
  if (document.activeElement === playBtn) playBtn.blur();
}

/** Back to a blank screen before another game is loaded (local mode). */
export function resetScreen() {
  app.classList.remove('has-started', 'idle');
  stopIdleTimer();
  showPaused(false);
  errorOverlay.hidden = true;
  setPauseEnabled(false);
  canvas.hidden = true;
  cover.hidden = true;
  // Clear the last frame so a new game never briefly shows the old one.
  try { canvas.getContext('2d', { alpha: false }).clearRect(0, 0, SCREEN_WIDTH, SCREEN_HEIGHT); } catch (_) { /* no 2D context: nothing to clear */ }
}

/* ---- pause and mute controls -------------------------------------------- */

function setPauseEnabled(enabled) {
  for (const b of pauseBtns) b.disabled = !enabled;
}

export function showPaused(paused) {
  pausedOverlay.hidden = !paused;
  if (paused) setLabels(pauseBtns, 'Resume', 'Resume (Esc)');
  else setLabels(pauseBtns, 'Pause', 'Pause (Esc)');
}

export function showMuted(muted) {
  app.classList.toggle('is-muted', muted);
  for (const b of muteBtns) b.setAttribute('aria-pressed', String(muted));
  if (muted) setLabels(muteBtns, 'Unmute', 'Unmute (M)');
  else setLabels(muteBtns, 'Mute', 'Mute (M)');
}

/* ---- errors ------------------------------------------------------------- */

const ERRORS = {
  'no-game': ['No game selected', 'This player needs a game to load. Pick one from the library.'],
  'unknown-game': ['Game not found', 'There is no game with that name in the library. It may have been renamed or removed.'],
  'catalog': ['Could not load the library', 'The game list did not download. Check your connection and reload.'],
  'rom': ['Could not load the game', 'The game file did not download. Check your connection and reload.'],
  'wasm': ['Your browser cannot run the player', 'It needs WebAssembly. Try a current version of Chrome, Safari or Firefox.'],
  'emulator': ['The emulator did not start', 'Something went wrong while starting the game. Reload to try again.'],
};

/** Replace the screen with the error panel for `code`. @returns {string} its title */
export function showErrorPanel(code) {
  const [title, text] = ERRORS[code] || ERRORS.emulator;
  errorTitle.textContent = title;
  errorText.textContent = text;
  errorOverlay.hidden = false;
  startOverlay.hidden = true;
  pausedOverlay.hidden = true;
  cover.hidden = true;
  canvas.hidden = true;
  pad.hidden = true;
  setPauseEnabled(false);
  setDocumentTitle(title);
  return title;
}

/** Local mode: there is no library to send the player back to. */
export function hideLibraryLink() {
  errorOverlay.querySelector('.error-link').hidden = true;
}

/* ---- the screen layout's bar hides while playing with a mouse ----------- */

let idleTimer = 0;

export function bumpIdle() {
  app.classList.remove('idle');
  clearTimeout(idleTimer);
  idleTimer = setTimeout(() => app.classList.add('idle'), BAR_IDLE_MS);
}

export function stopIdleTimer() {
  clearTimeout(idleTimer);
}

export function bindIdle() {
  app.addEventListener('pointermove', (e) => { if (e.pointerType === 'mouse') bumpIdle(); }, { passive: true });
  bar.addEventListener('focusin', bumpIdle);
}

/* ---- fullscreen --------------------------------------------------------- */

export const fullscreenEnabled = !!(document.fullscreenEnabled || document.webkitFullscreenEnabled);

function fullscreenElement() {
  return document.fullscreenElement || document.webkitFullscreenElement;
}

export function toggleFullscreen() {
  try {
    if (fullscreenElement()) {
      (document.exitFullscreen || document.webkitExitFullscreen).call(document);
    } else {
      const p = (root.requestFullscreen || root.webkitRequestFullscreen).call(root);
      if (p && p.catch) p.catch(() => {});
    }
  } catch (_) { /* refused (e.g. iframe without allow="fullscreen"): stay as we are */ }
}

function onFullscreenChange() {
  const on = !!fullscreenElement();
  app.classList.toggle('is-fullscreen', on);
  if (on) setLabels(fsBtns, 'Exit fullscreen', 'Exit fullscreen (F)');
  else setLabels(fsBtns, 'Fullscreen', 'Fullscreen (F)');
}

/** Reveal the fullscreen buttons where fullscreen is possible. @param {(e: Event) => void} onClick */
export function bindFullscreen(onClick) {
  if (!fullscreenEnabled) return;
  for (const b of fsBtns) {
    b.hidden = false;
    b.addEventListener('click', onClick);
  }
  document.addEventListener('fullscreenchange', onFullscreenChange);
  document.addEventListener('webkitfullscreenchange', onFullscreenChange);
}
