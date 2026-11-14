/*
 * Fetches the emulator on intent, never on page load: emulator.js, binjgb.js
 * and binjgb.wasm in parallel, the wasm compiled while it streams in when
 * served as application/wasm. emulator.js is the one module that calls binjgb.
 */
import { BINJGB_JS, BINJGB_WASM } from './config.js';
import { mark } from './debug.js';

let engine = null;          // { GBEmulator, module } once loaded
let enginePromise = null;

/** binjgb.js defines window.Binjgb; inject it once. */
function loadBinjgbScript(src) {
  return new Promise((resolve, reject) => {
    if (typeof window.Binjgb === 'function') return resolve();
    const s = document.createElement('script');
    s.src = src;
    s.async = true;
    s.onload = () => (typeof window.Binjgb === 'function' ? resolve() : reject(new Error('binjgb missing')));
    s.onerror = () => reject(new Error('binjgb.js did not load'));
    document.head.appendChild(s);
  });
}

async function compileWasm(url) {
  const res = await fetch(url, { credentials: 'same-origin' });
  if (!res.ok) throw new Error('HTTP ' + res.status);
  const type = res.headers.get('Content-Type') || '';
  if (typeof WebAssembly.compileStreaming === 'function' && type.indexOf('application/wasm') === 0) {
    try {
      return await WebAssembly.compileStreaming(res);
    } catch (_) { /* fall back to a plain download below */ }
    const again = await fetch(url, { credentials: 'same-origin' });
    if (!again.ok) throw new Error('HTTP ' + again.status);
    return WebAssembly.compile(await again.arrayBuffer());
  }
  return WebAssembly.compile(await res.arrayBuffer());
}

/** The engine if it has finished loading, else null. */
export function loadedEngine() {
  return engine;
}

/** Start loading (once) and resolve with { GBEmulator, module }. */
export function loadEngine() {
  if (enginePromise) return enginePromise;
  mark('intent');
  const emulatorP = import('./emulator.js');
  const scriptP = loadBinjgbScript(BINJGB_JS);
  const wasmP = compileWasm(BINJGB_WASM);
  // Never leave an early rejection unhandled; the await below reports it.
  for (const p of [emulatorP, scriptP, wasmP]) p.catch(() => {});
  enginePromise = (async () => {
    const [emulator, , compiled] = await Promise.all([emulatorP, scriptP, wasmP]);
    const module = await emulator.instantiateBinjgb(compiled);
    engine = { GBEmulator: emulator.GBEmulator, module };
    mark('engine');
    return engine;
  })();
  enginePromise.catch(() => {});
  return enginePromise;
}
