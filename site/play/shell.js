/*
 * Shell and layout: device (the whole handheld) or screen (the screen only),
 * letterboxing the 160x144 screen on whole device pixels, touch mode for the
 * screen layout, and the shell colour with its picker. The pre-paint script
 * in index.html makes the first choice of layout and colour; this keeps them
 * up to date.
 */
import {
  forcedLayout, DEVICE_MAX_ASPECT, SCREEN_WIDTH, SCREEN_HEIGHT,
  SHELLS, SHELL_KEY, DEFAULT_SHELL,
} from './config.js';
import { readStored, writeStored } from './storage.js';
import { notifyShell } from './parent.js';
import { root, app, viewport, screenEl, pad, picker, shellBtn, state, announce } from './ui.js';

/** Snap to a whole number of device pixels per Game Boy pixel when that keeps at least this share of the size. */
const INTEGER_SCALE_MIN_FILL = 0.86;
/** Portrait touch screens: the screen sits this close (px) to the top, leaving the pad within thumb reach. */
const PORTRAIT_TOUCH_TOP = 12;

/* ---- layout ------------------------------------------------------------- */

function chooseLayout() {
  if (forcedLayout) return forcedLayout;
  const w = window.innerWidth, h = window.innerHeight;
  return h > 0 && w / h <= DEVICE_MAX_ASPECT ? 'device' : 'screen';
}

/** 'device' | 'screen', as shown on <html data-layout>. */
export function currentLayout() {
  return root.dataset.layout;
}

export function updateLayout() {
  const next = chooseLayout();
  if (next === root.dataset.layout) return;
  root.dataset.layout = next;
  if (next === 'screen') closePicker(false);
}

/** Size and centre the screen in its box (the bezel, or the whole frame). */
export function fit() {
  const w = viewport.clientWidth;
  const h = viewport.clientHeight;
  if (!w || !h) return;
  const dpr = window.devicePixelRatio || 1;
  let scale = Math.min(w / SCREEN_WIDTH, h / SCREEN_HEIGHT);
  const deviceScale = scale * dpr;
  const intScale = Math.floor(deviceScale);
  if (intScale >= 1 && intScale / deviceScale >= INTEGER_SCALE_MIN_FILL) scale = intScale / dpr;
  const snap = (px) => Math.round(px * dpr) / dpr;
  const sw = snap(SCREEN_WIDTH * scale);
  const sh = snap(SCREEN_HEIGHT * scale);
  const left = snap((w - sw) / 2);
  const centredTop = snap((h - sh) / 2);
  const portraitTouch = currentLayout() === 'screen' && app.classList.contains('touch') && h > w;
  const top = portraitTouch ? Math.min(PORTRAIT_TOUCH_TOP, centredTop) : centredTop;
  const s = screenEl.style;
  s.width = sw + 'px';
  s.height = sh + 'px';
  s.left = left + 'px';
  s.top = top + 'px';
  s.setProperty('--sw', sw + 'px');
}

/** Touch mode: in the screen layout, the on-screen pad appears below or beside the screen. */
export function setTouchMode(on) {
  if (app.classList.contains('touch') === on) return;
  app.classList.toggle('touch', on);
  if (state !== 'error') pad.hidden = !on;
  requestAnimationFrame(fit);
}

export function bindLayout() {
  if ('ResizeObserver' in window) new ResizeObserver(fit).observe(viewport);
  window.addEventListener('resize', () => { updateLayout(); fit(); });
}

/* ---- shell colour ------------------------------------------------------- */

const isShell = (id) => Object.prototype.hasOwnProperty.call(SHELLS, id);

export function readShell() {
  const id = readStored(SHELL_KEY);
  return id && isShell(id) ? id : DEFAULT_SHELL;
}

export function applyShell(id) {
  if (!isShell(id)) id = DEFAULT_SHELL;
  root.dataset.shell = id;
  root.style.setProperty('--shell', SHELLS[id].hex);
  for (const sw of picker.querySelectorAll('.swatch')) {
    sw.setAttribute('aria-pressed', String(sw.dataset.shell === id));
  }
}

/** The visitor picked a colour: show it, remember it, tell the parent page. */
function chooseShell(id) {
  if (!isShell(id)) return;
  applyShell(id);
  writeStored(SHELL_KEY, id);
  notifyShell(id);
  announce('Shell colour: ' + SHELLS[id].name);
}

/* ---- colour picker ------------------------------------------------------ */

export function pickerOpen() {
  return !picker.hidden;
}

function openPicker() {
  picker.hidden = false;
  shellBtn.setAttribute('aria-expanded', 'true');
  const current = picker.querySelector('.swatch[aria-pressed="true"]') || picker.querySelector('.swatch');
  if (current) current.focus({ preventScroll: true });
}

/** @param {boolean} refocus  return focus to the shell button even if it was not in the picker */
export function closePicker(refocus) {
  if (picker.hidden) return;
  const hadFocus = picker.contains(document.activeElement);
  picker.hidden = true;
  shellBtn.setAttribute('aria-expanded', 'false');
  if (refocus || hadFocus) shellBtn.focus({ preventScroll: true });
}

export function bindShellPicker() {
  shellBtn.addEventListener('click', () => (picker.hidden ? openPicker() : closePicker(true)));
  picker.addEventListener('click', (e) => {
    const sw = e.target.closest && e.target.closest('.swatch');
    if (sw) chooseShell(sw.dataset.shell);
  });
  window.addEventListener('pointerdown', (e) => {
    if (!picker.hidden && !picker.contains(e.target) && !shellBtn.contains(e.target)) closePicker(false);
  }, true);
  picker.addEventListener('focusout', (e) => {
    if (!picker.hidden && e.relatedTarget && !picker.contains(e.relatedTarget) && e.relatedTarget !== shellBtn) closePicker(false);
  });
  // Another tab or the site page changed the colour.
  window.addEventListener('storage', (e) => {
    if (e.key === SHELL_KEY || e.key === null) applyShell(readShell());
  });
}
