/*
 * Input: keyboard, pointers (shell keys and touch pad) and gamepads. Each
 * source keeps a bit mask (bit i = BUTTONS[i]); their union is the one
 * pressed state, pushed to the emulator and drawn as .on on every element
 * with that data-key. Player commands are injected by player.js so this
 * module does not depend on the session.
 */
import { BUTTONS, BIT } from './config.js';
import { state, picker, fullscreenEnabled, toggleFullscreen } from './ui.js';
import { pickerOpen, closePicker, setTouchMode } from './shell.js';

let commands = null;     // { start, pause, resume, toggleMute }
let target = null;       // the running GBEmulator, if any

let keyMask = 0;
let gamepadMask = 0;
const pointerMasks = new Map();   // pointerId -> mask
const pointerZones = new Map();   // pointerId -> [data-zone] element it went down on
let shownMask = 0;                // last merged mask, as pushed and drawn

// Every element that shows a button's state (touch pad and shell), per button.
const keyEls = BUTTONS.map((b) => Array.from(document.querySelectorAll(`[data-key="${b}"]`)));

/* ---- the merged mask ---------------------------------------------------- */

function applyInput() {
  let mask = keyMask | gamepadMask;
  for (const m of pointerMasks.values()) mask |= m;
  if (target) for (let i = 0; i < BUTTONS.length; i++) target.setButton(BUTTONS[i], (mask >> i) & 1);
  const changed = mask ^ shownMask;
  if (changed) {
    for (let i = 0; i < BUTTONS.length; i++) {
      if (!(changed & (1 << i))) continue;
      const on = !!(mask & (1 << i));
      for (const el of keyEls[i]) el.classList.toggle('on', on);
    }
  }
  shownMask = mask;
}

/** Route input to `emu` (or nowhere, with null) and push the current state to it. */
export function setInputTarget(emu) {
  target = emu;
  applyInput();
}

/** Let go of everything, e.g. on pause, so no button stays stuck down. */
export function releaseAll() {
  keyMask = 0;
  gamepadMask = 0;
  pointerMasks.clear();
  pointerZones.clear();
  applyInput();
}

/** Names of the buttons currently pressed (for ?debug=1). */
export function pressedButtons() {
  return BUTTONS.filter((b, i) => shownMask & (1 << i));
}

/* ---- keyboard ----------------------------------------------------------- */

const KEYMAP = {
  ArrowUp: 'up', ArrowDown: 'down', ArrowLeft: 'left', ArrowRight: 'right',
  KeyX: 'a', KeyZ: 'b', Enter: 'start', NumpadEnter: 'start',
  ShiftLeft: 'select', ShiftRight: 'select', Tab: 'select',
};

function isControl(el) {
  return el && el !== document.body && el.closest && el.closest('button, a, input, select, textarea');
}

function onKeyDown(e) {
  if (pickerOpen()) {
    if (e.code === 'Escape') { e.preventDefault(); closePicker(true); return; }
    if (picker.contains(e.target)) return;
  }
  if (e.ctrlKey || e.metaKey || e.altKey) return;
  const btn = KEYMAP[e.code];
  // A focused button or link keeps its own Enter / Space / Tab behaviour.
  if (isControl(e.target) && (e.code === 'Enter' || e.code === 'NumpadEnter' || e.code === 'Space' || e.code === 'Tab')) return;

  if (state === 'ready' || state === 'loading') {
    if ((btn && e.code !== 'Tab') || e.code === 'Space') {
      e.preventDefault();
      commands.start();
    }
    return;
  }
  if (state === 'paused') {
    if (e.code === 'Escape' || e.code === 'KeyP' || e.code === 'Space') { e.preventDefault(); commands.resume(); }
    else if (e.code === 'KeyM') commands.toggleMute();
    else if (e.code === 'KeyF' && fullscreenEnabled) toggleFullscreen();
    return;
  }
  if (state !== 'running') return;

  if (btn) {
    e.preventDefault();
    const bit = BIT[btn];
    if (!(keyMask & bit)) { keyMask |= bit; applyInput(); }
    return;
  }
  switch (e.code) {
    case 'Escape': case 'KeyP': e.preventDefault(); commands.pause(); break;
    case 'KeyM': commands.toggleMute(); break;
    case 'KeyF': if (fullscreenEnabled) toggleFullscreen(); break;
    case 'Space': e.preventDefault(); break; // keep the page from scrolling
  }
}

function onKeyUp(e) {
  const btn = KEYMAP[e.code];
  if (!btn) return;
  if (state === 'running') e.preventDefault();
  const bit = BIT[btn];
  if (keyMask & bit) { keyMask &= ~bit; applyInput(); }
}

/* ---- pointers: the shell's keys (device) and the touch pad (screen) ----- */

const DPAD_DIAGONAL = 0.383;   // sin(22.5°): 8-way sectors, so diagonals are easy to hit
const DPAD_DEAD_ZONE = 0.18;   // share of the D-pad's radius around the centre that presses nothing
const HAPTIC_MS = 6;

function dpadMask(zone, x, y) {
  const r = zone.getBoundingClientRect();
  const dx = (x - (r.left + r.width / 2)) / (r.width / 2);
  const dy = (y - (r.top + r.height / 2)) / (r.height / 2);
  const d = Math.hypot(dx, dy);
  if (d < DPAD_DEAD_ZONE) return 0;
  const nx = dx / d, ny = dy / d;
  let m = 0;
  if (nx > DPAD_DIAGONAL) m |= BIT.right;
  if (nx < -DPAD_DIAGONAL) m |= BIT.left;
  if (ny > DPAD_DIAGONAL) m |= BIT.down;
  if (ny < -DPAD_DIAGONAL) m |= BIT.up;
  return m;
}

function pointerMask(zone, x, y) {
  if (zone.dataset.zone === 'dpad') return dpadMask(zone, x, y);
  // Buttons: whatever button is under the finger now (slide between A and B).
  const el = document.elementFromPoint(x, y);
  const hit = el && el.closest && el.closest('[data-zone="buttons"] [data-key]');
  return hit ? (BIT[hit.dataset.key] || 0) : 0;
}

function onZoneDown(e) {
  if (e.pointerType === 'mouse' && e.button !== 0) return;
  e.preventDefault();
  closePicker(false);
  if (state === 'ready' || state === 'loading') commands.start();
  else if (state === 'paused') commands.resume();
  const zone = e.currentTarget;
  pointerZones.set(e.pointerId, zone);
  pointerMasks.set(e.pointerId, pointerMask(zone, e.clientX, e.clientY));
  applyInput();
  if (navigator.vibrate && e.pointerType === 'touch') { try { navigator.vibrate(HAPTIC_MS); } catch (_) { /* no haptics */ } }
}

function onZoneMove(e) {
  const zone = pointerZones.get(e.pointerId);
  if (!zone) return;
  e.preventDefault();
  const next = pointerMask(zone, e.clientX, e.clientY);
  if (next === pointerMasks.get(e.pointerId)) return;
  pointerMasks.set(e.pointerId, next);
  applyInput();
}

function onZoneUp(e) {
  if (!pointerZones.has(e.pointerId)) return;
  pointerZones.delete(e.pointerId);
  pointerMasks.delete(e.pointerId);
  applyInput();
}

/* ---- gamepads (standard mapping; A/B by position, like a Game Boy) ------ */

const hasGamepadApi = typeof navigator.getGamepads === 'function';
const GAMEPAD_IDLE_POLL_FRAMES = 60;   // until a pad shows up, look about once a second
const AXIS_THRESHOLD = 0.5;
// Standard-mapping button indices. Face buttons are named by position.
const GP = {
  faceBottom: 0, faceRight: 1, faceLeft: 2, faceTop: 3,
  select: 8, start: 9, up: 12, down: 13, left: 14, right: 15,
};
let gamepadSeen = false;
let pollCountdown = 0;

function gpPressed(buttons, i) {
  const b = buttons[i];
  return b !== undefined && b !== null && b.pressed;
}

function pollGamepads() {
  let pads;
  try { pads = navigator.getGamepads(); } catch (_) { return; }
  if (!pads) return;
  let m = 0;
  for (let i = 0; i < pads.length; i++) {
    const gp = pads[i];
    if (!gp || !gp.connected) continue;
    gamepadSeen = true;
    const bt = gp.buttons;
    const ax = gp.axes[0] || 0, ay = gp.axes[1] || 0;
    if (gpPressed(bt, GP.up) || ay < -AXIS_THRESHOLD) m |= BIT.up;
    if (gpPressed(bt, GP.down) || ay > AXIS_THRESHOLD) m |= BIT.down;
    if (gpPressed(bt, GP.left) || ax < -AXIS_THRESHOLD) m |= BIT.left;
    if (gpPressed(bt, GP.right) || ax > AXIS_THRESHOLD) m |= BIT.right;
    // A sits up and to the right of B on a Game Boy.
    if (gpPressed(bt, GP.faceRight) || gpPressed(bt, GP.faceTop)) m |= BIT.a;
    if (gpPressed(bt, GP.faceBottom) || gpPressed(bt, GP.faceLeft)) m |= BIT.b;
    if (gpPressed(bt, GP.start)) m |= BIT.start;
    if (gpPressed(bt, GP.select)) m |= BIT.select;
  }
  if (m !== gamepadMask) { gamepadMask = m; applyInput(); }
}

/** Called once per animation frame while running: every frame once a pad has been seen. */
export function pollGamepadsOnFrame() {
  if (!hasGamepadApi || !(gamepadSeen || --pollCountdown <= 0)) return;
  pollCountdown = GAMEPAD_IDLE_POLL_FRAMES;
  pollGamepads();
}

/* ---- wiring ------------------------------------------------------------- */

/** @param {{ start: Function, pause: Function, resume: Function, toggleMute: Function }} playerCommands */
export function bindInput(playerCommands) {
  commands = playerCommands;
  window.addEventListener('keydown', onKeyDown);
  window.addEventListener('keyup', onKeyUp);
  window.addEventListener('blur', () => { keyMask = 0; applyInput(); });
  // The first touch anywhere switches the screen layout to touch controls.
  window.addEventListener('pointerdown', (e) => {
    if (e.pointerType === 'touch') setTouchMode(true);
  }, { capture: true, passive: true });
  window.addEventListener('gamepadconnected', () => { gamepadSeen = true; });

  for (const el of document.querySelectorAll('[data-zone]')) {
    el.addEventListener('pointerdown', onZoneDown);
    el.addEventListener('contextmenu', (e) => e.preventDefault());
    // iOS Safari: stop long-press magnifier / double-tap zoom on the controls.
    el.addEventListener('touchstart', (e) => e.preventDefault(), { passive: false });
  }
  window.addEventListener('pointermove', onZoneMove, { passive: false });
  window.addEventListener('pointerup', onZoneUp);
  window.addEventListener('pointercancel', onZoneUp);
}
