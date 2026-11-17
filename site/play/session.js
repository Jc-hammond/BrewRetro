/*
 * The play session: catalog lookup, loading on intent, start / pause /
 * resume, the frame loop, battery saves, automatic pausing (hidden page,
 * scrolled away) and replacing the game in local mode. Owns the emulator
 * and the AudioContext.
 *
 * Intent (pointer, focus or touch on Play or a key) calls warm(): ROM, save
 * and engine load in parallel. A press calls requestStart(), which unlocks
 * audio inside the gesture and starts once everything has arrived.
 */
import {
  slug, localMode, SLUG_RE, SLUG_MAX_LENGTH, CATALOG_URL, SITE_ROOT, SAVE_DEBOUNCE_MS, ASSET_VERSION_LENGTH,
} from './config.js';
import { loadSave, storeSave } from './saves.js';
import { loadEngine, loadedEngine } from './engine.js';
import { setInputTarget, releaseAll, pollGamepadsOnFrame } from './input.js';
import { notify } from './parent.js';
import { countPlay } from './plays.js';
import { mark } from './debug.js';
import {
  app, canvas, pad, startOverlay, playBtn, state, setState, announce,
  showGameTitle, showCover, setPlayButton, showStarted, showPaused, showMuted,
  showErrorPanel, resetScreen, bumpIdle, stopIdleTimer,
} from './ui.js';

let game = null;            // catalog entry, or { title } in local mode
let romBuffer = null;
let saveBytes = null;       // battery save to load before the first frame
let audioCtx = null;
let emu = null;
let rafId = 0;
let wantStart = false;      // Play was pressed; start once the assets are ready
let assetsReady = false;
let hasStarted = false;
let autoPaused = false;     // paused by visibility, so it may resume by itself
let muted = false;
let inView = true;
let engineFailed = false;   // local mode: later ROMs cannot run either
let saveTimer = 0;
let saveDirty = false;
let gamePromise = null;
let warmPromise = null;

/* ---- errors ------------------------------------------------------------- */

function showError(code, detail) {
  if (state === 'error') return;
  stopLoop();
  setState('error');
  const title = showErrorPanel(code);
  // The only console output: the underlying cause, for whoever debugs a report.
  if (detail) console.warn('[player]', code, detail);
  notify('error', { code, message: title });
}

/** The engine cannot run here (no WebAssembly, or it failed to load). */
export function failEngine(err) {
  engineFailed = true;
  showError('wasm', err);
}

/* ---- frame loop: no allocations and no layout reads in here ------------- */

function frame(t) {
  rafId = 0;
  if (state !== 'running' || !emu) return;
  pollGamepadsOnFrame();
  try {
    emu.step(t);
  } catch (err) {
    showError('emulator', err);
    return;
  }
  rafId = requestAnimationFrame(frame);
}

function startLoop() {
  if (!rafId) rafId = requestAnimationFrame(frame);
}

function stopLoop() {
  if (rafId) cancelAnimationFrame(rafId);
  rafId = 0;
}

/* ---- loading ------------------------------------------------------------ */

/** Catalog mode: look up ?g= in games.json and show its start screen. */
export async function openCatalogGame() {
  if (!slug) return showError('no-game');
  if (typeof WebAssembly !== 'object') return showError('wasm');
  if (!SLUG_RE.test(slug) || slug.length > SLUG_MAX_LENGTH) return showError('unknown-game');

  let catalog;
  try {
    const res = await fetch(CATALOG_URL, { cache: 'no-cache' });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    catalog = await res.json();
  } catch (err) {
    return showError('catalog', err);
  }
  game = catalog && Array.isArray(catalog.games) ? catalog.games.find((g) => g && g.slug === slug) : null;
  if (!game || !game.rom || !game.rom.path) return showError('unknown-game');

  showGameTitle(game.title);
  if (game.cover) showCover(versioned(game.cover), game.title);
  setState('ready');
  setPlayButton('Play', true);
  notify('ready');
  mark('ready');
  if (wantStart) {
    setPlayButton('Starting…', false);
    warm();
  }
}

/**
 * A ROM or cover path with the build in its address (`?v=` and the start of the ROM's SHA-256):
 * the files are cached for a day and an update replaces them under the same names, so a new
 * build must be a new address, or a returning player would get the old ROM for a day.
 */
function versioned(path) {
  const sha = game && game.rom && typeof game.rom.sha256 === 'string' ? game.rom.sha256 : '';
  return /^[0-9a-f]{64}$/.test(sha) ? `${path}?v=${sha.slice(0, ASSET_VERSION_LENGTH)}` : path;
}

/** Catalog mode: the ROM and its battery save. Rejects only if the ROM fails. */
function loadGame() {
  if (gamePromise) return gamePromise;
  const romP = fetch(SITE_ROOT + versioned(game.rom.path)).then((res) => {
    if (!res.ok) throw new Error('HTTP ' + res.status);
    return res.arrayBuffer();
  }).then((buf) => {
    if (!buf.byteLength) throw new Error('empty ROM');
    return buf;
  });
  const saveP = loadSave(game.rom.sha256).catch(() => null);
  gamePromise = (async () => {
    romBuffer = await romP;
    saveBytes = await saveP;
    mark('rom');
  })();
  gamePromise.catch(() => {});
  return gamePromise;
}

function onAssetsReady() {
  assetsReady = true;
  mark('assets');
  maybeStart();
}

/** Called on intent (hover, focus, touch) and on Play itself. Idempotent. */
function warm() {
  if (warmPromise || state === 'error') return warmPromise;
  if (localMode) {
    warmPromise = loadEngine().then(() => {
      if (state === 'error') return;
      notify('ready');
      if (game && romBuffer) {
        assetsReady = true;
        setPlayButton('Play', true);
        maybeStart();
      }
    }, failEngine);
    return warmPromise;
  }
  if (!game) return null;
  const gameP = loadGame();
  const engineP = loadEngine();
  // A ROM failure is reported in preference to an engine failure.
  warmPromise = gameP.then(
    () => engineP.then(onAssetsReady, (err) => showError('wasm', err)),
    (err) => showError('rom', err));
  return warmPromise;
}

/* ---- battery saves (catalog mode only) ---------------------------------- */

function scheduleSave() {
  saveDirty = true;
  clearTimeout(saveTimer);
  saveTimer = setTimeout(flushSave, SAVE_DEBOUNCE_MS);
}

function flushSave() {
  clearTimeout(saveTimer);
  saveTimer = 0;
  if (!saveDirty || !emu) return;
  saveDirty = false;
  let bytes = null;
  try { bytes = emu.readExtRam(); } catch (_) { return; }
  if (bytes && bytes.length) storeSave(game.rom.sha256, bytes).catch(() => {});
}

/* ---- start / pause / resume --------------------------------------------- */

export function requestStart() {
  if (hasStarted || state === 'error' || wantStart) return;
  // Local mode has nothing to start until the parent sends a ROM.
  if (!game && localMode) return;
  mark('play');
  wantStart = true;
  // Create and unlock audio inside the user gesture.
  try {
    const AC = window.AudioContext || window.webkitAudioContext;
    audioCtx = new AC({ latencyHint: 'interactive' });
    if (audioCtx.state !== 'running') audioCtx.resume().catch(() => {});
  } catch (err) {
    showError('emulator', err);
    return;
  }
  // A press that beats the catalog is remembered; boot() carries on from here once it arrives.
  if (!game) return;
  setPlayButton('Starting…', false);
  warm();
  maybeStart();
}

function maybeStart() {
  if (!wantStart || !assetsReady || hasStarted || state === 'error') return;
  try {
    const { GBEmulator, module } = loadedEngine();
    emu = new GBEmulator(module, romBuffer, audioCtx, canvas);
    if (saveBytes) emu.loadExtRam(saveBytes);   // before the first frame
    saveBytes = null;
    if (!localMode) emu.onExtRamWrite = scheduleSave;
    emu.setMuted(muted);
  } catch (err) {
    showError('emulator', err);
    return;
  }
  hasStarted = true;
  showStarted();
  setInputTarget(emu);
  setState('running');
  emu.resetClock();
  startLoop();
  bumpIdle();
  announce('Playing ' + game.title);
  mark('started');
  notify('started');
  countPlay();
  if (document.hidden || !inView) pause(true);
}

/** @param {boolean} [auto]  paused by visibility rather than by the player */
export function pause(auto) {
  if (state !== 'running') return;
  stopLoop();
  setState('paused');
  autoPaused = !!auto;
  releaseAll();
  if (audioCtx) audioCtx.suspend().catch(() => {});
  flushSave();
  showPaused(true);
  announce('Paused');
  notify('paused');
}

export function resume() {
  if (state !== 'paused' || !emu) return;
  autoPaused = false;
  showPaused(false);
  if (audioCtx && audioCtx.state !== 'closed') audioCtx.resume().catch(() => {});
  emu.resetClock();
  setState('running');
  startLoop();
  bumpIdle();
  announce('Playing');
  notify('resumed');
}

export function togglePause() {
  if (state === 'paused') resume(); else pause();
}

export function toggleMute() {
  muted = !muted;
  showMuted(muted);
  if (emu) emu.setMuted(muted);
}

/* ---- automatic pausing and page lifecycle ------------------------------- */

function autoPauseCheck() {
  if (document.hidden || !inView) {
    if (state === 'running') pause(true);
  } else if (state === 'paused' && autoPaused) {
    resume();
  }
}

function onPageHide(e) {
  if (state === 'running') pause(true);
  flushSave();
  stopLoop();
  stopIdleTimer();
  if (!e.persisted && audioCtx) audioCtx.close().catch(() => {});
}

export function bindLifecycle() {
  document.addEventListener('visibilitychange', autoPauseCheck);
  // Pause when the player is scrolled out of view; resume only if we paused it.
  if ('IntersectionObserver' in window) {
    new IntersectionObserver((entries) => {
      const visible = entries[entries.length - 1].isIntersecting;
      if (visible === inView) return;
      inView = visible;
      autoPauseCheck();
    }).observe(app);
  }
  window.addEventListener('pagehide', onPageHide);
}

/** Pointing at, focusing or touching the controls warms the engine and ROM. */
export function bindIntent() {
  const onIntent = () => { warm(); };
  for (const el of [playBtn, startOverlay]) {
    el.addEventListener('pointerenter', onIntent, { passive: true });
    el.addEventListener('focus', onIntent, { passive: true });
    el.addEventListener('touchstart', onIntent, { passive: true });
  }
  // Pressing any shell or pad key also starts the game, so hovering one warms too.
  for (const el of document.querySelectorAll('[data-zone]')) {
    el.addEventListener('pointerenter', onIntent, { passive: true });
  }
}

/* ---- local mode: replacing the game ------------------------------------- */

/** Stop and free the current game: no loop, audio or input left behind. */
function teardownGame() {
  stopLoop();
  releaseAll();
  if (emu) { try { emu.destroy(); } catch (_) { /* half-built emulator: nothing more to free */ } }
  emu = null;
  setInputTarget(null);
  if (audioCtx) audioCtx.close().catch(() => {});
  audioCtx = null;
  hasStarted = false;
  wantStart = false;
  autoPaused = false;
  assetsReady = false;
  resetScreen();
}

/** Show a ROM sent by the parent page, ready to start on the next gesture. */
export function openLocalGame(rom, title) {
  teardownGame();
  romBuffer = rom;
  game = { title };
  showGameTitle(title);
  startOverlay.hidden = false;
  pad.hidden = !app.classList.contains('touch');
  setState('ready');
  if (engineFailed) {
    showError('wasm');
  } else if (loadedEngine()) {
    assetsReady = true;
    setPlayButton('Play', true);
  } else {
    setPlayButton('Loading…', false);
    warm();   // a ROM arriving is the user's intent to play it
  }
  announce(title + ' loaded. Press Play to start.');
}

/** Whether a real frame is on the canvas to capture. */
export function hasFrame() {
  return (state === 'running' || state === 'paused') && !!emu && emu.framesDrawn > 0;
}

/* ---- diagnostics (?debug=1) ---------------------------------------------- */

export function sessionStats() {
  return {
    state,
    frames: emu ? emu.framesDrawn : 0,
    ticks: emu ? emu.ticks : 0,
    audio: audioCtx ? audioCtx.state : 'none',
    queue: emu ? emu.queueAvg : 0,
    extRamSize: emu ? emu.extRamSize : 0,
    inView,
  };
}

export function currentEmulator() {
  return emu;
}
