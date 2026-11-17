/*
 * Brew Retro player, play/index.html?g=<slug> (or ?local=1): the entry
 * module. It wires the controls to the session and boots the right mode.
 * Contract (docs/specs/): SPEC.md "Player contract", SPEC-V1-UPLOAD.md "Player local ROM
 * mode", SPEC-V2.md "Player" and "Shared browser storage".
 *
 * Modules (each imports only from those listed before it):
 *   config.js   URL parameters, shared constants, tuning
 *   storage.js  guarded localStorage
 *   debug.js    load timings and the ?debug=1 hooks
 *   ui.js       DOM references, lifecycle state, presentational helpers
 *   parent.js   messages to and from the framing page
 *   fullscreen.js  the browser's fullscreen, or filling the framing page
 *   shell.js    layout, screen scaling, touch mode, shell colour and picker
 *   input.js    keyboard, pointer and gamepad input
 *   saves.js    battery saves in IndexedDB
 *   engine.js   fetching the emulator on intent
 *   plays.js    play counting
 *   session.js  the play session's lifecycle
 *   local.js    local ROM mode for the upload page
 * emulator.js (the binjgb wrapper) is imported by engine.js on intent only.
 */
import { localMode, debug } from './config.js';
import { installDebugHooks } from './debug.js';
import {
  root, cover, startOverlay, playBtn, pausedOverlay, resumeBtn, pauseBtns, muteBtns,
  bindIdle,
} from './ui.js';
import { toggleFullscreen, bindFullscreen } from './fullscreen.js';
import { applyShell, readShell, updateLayout, fit, setTouchMode, bindLayout, bindShellPicker, currentLayout } from './shell.js';
import { bindInput, pressedButtons } from './input.js';
import {
  openCatalogGame, requestStart, pause, resume, togglePause, toggleMute,
  bindLifecycle, bindIntent, sessionStats, currentEmulator,
} from './session.js';
import { bootLocal } from './local.js';

/** A mouse click should not leave focus on the button, or Enter (Start) would press it again. */
function blurAfterMouse(fn) {
  return (e) => {
    fn();
    if (e.detail > 0 && e.currentTarget.blur) e.currentTarget.blur();
  };
}

function bindButtons() {
  playBtn.addEventListener('click', (e) => { e.stopPropagation(); requestStart(); });
  startOverlay.addEventListener('click', () => requestStart());
  cover.addEventListener('click', () => requestStart());
  resumeBtn.addEventListener('click', blurAfterMouse(resume));
  pausedOverlay.addEventListener('click', (e) => { if (e.target === pausedOverlay) resume(); });
  for (const b of pauseBtns) b.addEventListener('click', blurAfterMouse(togglePause));
  for (const b of muteBtns) b.addEventListener('click', blurAfterMouse(toggleMute));
  bindFullscreen(blurAfterMouse(toggleFullscreen));
}

function boot() {
  applyShell(readShell());
  updateLayout();
  bindButtons();
  bindShellPicker();
  bindInput({ start: requestStart, pause, resume, toggleMute });
  bindIdle();
  bindLifecycle();
  bindLayout();
  bindIntent();
  setTouchMode(!!(window.matchMedia && matchMedia('(pointer: coarse)').matches));
  fit();
  if (localMode) bootLocal();
  else openCatalogGame();
}

if (debug) {
  installDebugHooks(() => {
    const s = sessionStats();
    return {
      state: s.state, frames: s.frames, ticks: s.ticks, audio: s.audio, queue: s.queue,
      extRamSize: s.extRamSize, pressed: pressedButtons(), layout: currentLayout(),
      shell: root.dataset.shell, inView: s.inView,
    };
  }, currentEmulator);
}

boot();
