/*
 * Fullscreen, behind one button. A page that frames the player offers to fill
 * its window with it (`page-fullscreen`, with the state it is in), and that is
 * what the button does there: the player asks with `toggle-page-fullscreen`
 * and `on`. It works everywhere, the iPhone included, which has no fullscreen
 * for a web page. The browser's own fullscreen is asked for on top, to hide
 * the browser's bars where it will; a browser that refuses changes nothing.
 * Opened on its own, the player has only the browser's fullscreen; with
 * neither, the buttons stay hidden.
 */
import { root, showFullscreenButtons, showFullscreen } from './ui.js';
import { onCommand, reply } from './parent.js';

const native = !!(document.fullscreenEnabled || document.webkitFullscreenEnabled);
let pageOffers = false;
let pageOn = false;
let shown = false;

function fullscreenElement() {
  return document.fullscreenElement || document.webkitFullscreenElement;
}

function enterNative() {
  if (!native || fullscreenElement()) return;
  try {
    const p = (root.requestFullscreen || root.webkitRequestFullscreen).call(root);
    if (p && p.catch) p.catch(() => {});
  } catch (_) { /* refused (e.g. iframe without allow="fullscreen"): stay as we are */ }
}

function exitNative() {
  if (!native || !fullscreenElement()) return;
  try {
    const p = (document.exitFullscreen || document.webkitExitFullscreen).call(document);
    if (p && p.catch) p.catch(() => {});
  } catch (_) { /* already out */ }
}

export function toggleFullscreen() {
  if (pageOffers) {
    const on = !pageOn;
    if (on) enterNative(); else exitNative();
    reply('toggle-page-fullscreen', { on });
  } else if (fullscreenElement()) exitNative();
  else enterNative();
}

/** Reveal the fullscreen buttons where fullscreen is possible. @param {(e: Event) => void} onClick */
export function bindFullscreen(onClick) {
  const reveal = () => {
    if (!shown) showFullscreenButtons(onClick);
    shown = true;
  };
  if (native) {
    const onChange = () => {
      const on = !!fullscreenElement();
      if (!pageOffers) showFullscreen(on);
      // Esc, or the phone's back gesture, left the browser's fullscreen: leave the filled window too.
      else if (!on && pageOn) reply('toggle-page-fullscreen', { on: false });
    };
    document.addEventListener('fullscreenchange', onChange);
    document.addEventListener('webkitfullscreenchange', onChange);
    reveal();
  }
  onCommand((d) => {
    if (d.type !== 'page-fullscreen') return;
    pageOffers = true;
    pageOn = d.on === true;
    reveal();
    showFullscreen(pageOn);
  });
}
