// The shell colour: the handheld's body colour is also the site's accent. The choice lives in
// localStorage, so the player, other tabs and every page follow it. The inline <script> in each
// page's <head> applies a stored choice before first paint; this module takes over from there.
import { DEFAULT_SHELL, SHELL_KEY, SHELLS } from './contract.js';
import { el } from './dom.js';
import { local } from './storage.js';

const isShell = (id) => SHELLS.some((s) => s.id === id);

function readShell() {
  const id = local.get(SHELL_KEY);
  return isShell(id) ? id : DEFAULT_SHELL;
}

/** Tint the page and sync the picker. Unknown ids fall back to the default. */
export function applyShell(id) {
  const shell = isShell(id) ? id : DEFAULT_SHELL;
  document.documentElement.dataset.shell = shell;
  for (const input of document.querySelectorAll('input[name="shell"]')) input.checked = input.value === shell;
}

/** Remember a choice; other tabs and the player frame hear it as a storage event. */
function chooseShell(id) {
  applyShell(id);
  local.set(SHELL_KEY, id);
}

/** Six swatches, one per handheld colour, in the footer's <fieldset data-shell-picker>. */
function buildPicker(box) {
  const row = el('div', { class: 'swatches' });
  for (const shell of SHELLS) {
    const input = el('input', { type: 'radio', name: 'shell', value: shell.id, 'aria-label': shell.name });
    input.addEventListener('change', () => { if (input.checked) chooseShell(shell.id); });
    const swatch = el('span', { 'aria-hidden': 'true', title: shell.name });
    swatch.style.setProperty('--swatch', shell.hex);
    row.append(el('label', { class: 'swatch' }, input, swatch));
  }
  box.replaceChildren(el('legend', { class: 'label' }, 'Shell colour'), row);
}

/** Build the picker, apply the stored shell, and follow changes made in other tabs and frames. */
export function initShell() {
  const picker = document.querySelector('[data-shell-picker]');
  if (picker) buildPicker(picker);
  applyShell(readShell());
  window.addEventListener('storage', (e) => {
    if (e.key === SHELL_KEY || e.key === null) applyShell(readShell());
  });
}
