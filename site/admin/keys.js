// Keyboard shortcuts: a few global ones (help, the six tabs) and each view's own, listed in the
// "?" help dialog in index.html. They never fire while typing in a field, with a modifier held,
// or while a dialog is open; the actions they start still ask before anything is sent.

const help = document.getElementById('help');
let viewKeys = {};

const GLOBAL = {
  1: () => { location.hash = '#home'; },
  2: () => { location.hash = '#submissions'; },
  3: () => { location.hash = '#reports'; },
  4: () => { location.hash = '#bans'; },
  5: () => { location.hash = '#library'; },
  6: () => { location.hash = '#feedback'; },
};

/** The current view's shortcuts, { key: handler } with lowercase keys; replaced on every view. */
export function setViewKeys(map) {
  viewKeys = map || {};
}

function openHelp() {
  if (typeof help.showModal === 'function') help.showModal();
  else help.setAttribute('open', '');
}

function isTyping(target) {
  return target instanceof Element
    && (target.closest('input, textarea, select, [contenteditable=""], [contenteditable="true"]') !== null);
}

/** Start listening; `enabled()` says whether shortcuts apply now (only while signed in). */
export function initKeys(enabled) {
  document.getElementById('help-button').addEventListener('click', openHelp);
  document.addEventListener('keydown', (e) => {
    if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey || e.isComposing || !enabled()) return;
    if (isTyping(e.target) || document.querySelector('dialog[open]')) return;
    if (e.key === '?') {
      e.preventDefault();
      openHelp();
      return;
    }
    const key = e.key.length === 1 ? e.key.toLowerCase() : e.key;
    const run = Object.prototype.hasOwnProperty.call(viewKeys, key) ? viewKeys[key] : GLOBAL[key];
    if (!run) return;
    e.preventDefault();
    run();
  });
}
