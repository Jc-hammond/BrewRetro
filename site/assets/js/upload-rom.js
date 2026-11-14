// Step 1 of upload.html, Insert: drop or choose a .gbc file and check it here in the browser,
// saying exactly what is wrong or summing up what was found. While this step is showing, a file
// dragged anywhere over the window lights up the slot and can be dropped anywhere.
import { MAX_ROM_BYTES } from './contract.js';
import { el } from './dom.js';
import { formatBytes } from './format.js';
import { checkRom, checkRomSize } from './romcheck.js';

const $ = (id) => document.getElementById(id);
const step = $('step-1');
const dropzone = $('dropzone');
const romButton = $('rom-button');
const romInput = $('rom-input');
const romResult = $('rom-result');
const romNext = $('rom-next');

let rom = null; // { bytes: Uint8Array, name, info } once a file has passed
let readToken = 0; // only the newest file read may report back
let onRom = () => {};

export const currentRom = () => rom;

/** "SPACE_ROCKS" -> "Space Rocks". Text that already mixes cases is left as its author wrote it. */
function tidy(raw, separators) {
  const s = raw.replace(separators, ' ').replace(/\s+/g, ' ').trim();
  const mixed = /[a-z]/.test(s) && /[A-Z]/.test(s);
  return mixed ? s : s.toLowerCase().replace(/(^|[\s:])(\p{L})/gu, (m, before, c) => before + c.toUpperCase());
}

/** The game's name as the ROM gives it, cleaned up: the header title, else the file name. */
export function romTitle(r) {
  return r.info.headerTitle
    ? tidy(r.info.headerTitle, /_+/g)
    : tidy(r.name.replace(/\.[^.]*$/, ''), /[_-]+/g);
}

/** One line about the file: "space_rocks.gbc · 32 KB · Color only · battery saves". */
export function romSummary(r) {
  const parts = [r.name, formatBytes(r.info.sizeBytes),
    r.info.cgb === 'only' ? 'Color only' : 'Color, runs on Game Boy too'];
  if (r.info.hasBattery) parts.push('battery saves');
  return parts.join(' · ');
}

function showRomProblem(fileName, errors) {
  dropzone.classList.add('is-bad');
  const box = el('div', { class: 'result result-bad' },
    el('p', { class: 'result-title' }, fileName ? `${fileName} can’t be used` : 'That can’t be used'));
  const list = el('ul');
  for (const e of errors) list.append(el('li', {}, e.message));
  box.append(list);
  if (rom) box.append(el('p', { class: 'result-note' }, `Still using ${rom.name}.`));
  romResult.replaceChildren(box);
}

/** The server turned the ROM down after the browser accepted it: say so here, by the slot. */
export function showRomRejected(message) {
  dropzone.classList.add('is-bad');
  romResult.replaceChildren(el('div', { class: 'result result-bad' },
    el('p', { class: 'result-title' }, 'Not sent'),
    el('p', {}, message)));
}

function showRomOk() {
  dropzone.classList.remove('is-bad');
  romResult.replaceChildren(el('div', { class: 'result result-ok' },
    el('p', { class: 'result-title' }, 'Inserted'),
    el('p', {}, romSummary(rom)),
    el('p', { class: 'result-note' }, 'To use a different build, drop it in the slot. You will print a new label for it.')));
  romNext.hidden = false;
}

async function handleFiles(files) {
  if (!files || !files.length) return;
  const token = ++readToken;
  if (files.length > 1) {
    showRomProblem('', [{ message: 'Drop one file at a time: just your game’s .gbc file.' }]);
    return;
  }
  const file = files[0];
  if (file.size === 0 || file.size > MAX_ROM_BYTES) {
    showRomProblem(file.name, [checkRomSize(file.size)]);
    return;
  }
  let bytes;
  try {
    bytes = new Uint8Array(await file.arrayBuffer());
  } catch {
    showRomProblem(file.name, [{ message: 'Your browser could not read this file. Try choosing it again.' }]);
    return;
  }
  if (token !== readToken) return;
  const result = checkRom(bytes);
  if (!result.ok) {
    showRomProblem(file.name, result.errors);
    return;
  }
  rom = { bytes, name: file.name, info: result.info };
  showRomOk();
  onRom(rom);
}

/** Dragging files over the window: the slot lights up while step 1 is showing. */
function bindWindowDrop() {
  const hasFiles = (e) => e.dataTransfer && Array.from(e.dataTransfer.types || []).includes('Files');
  const active = () => !step.hidden;
  let depth = 0; // dragenter and dragleave fire for every element crossed
  const setOver = (on) => dropzone.classList.toggle('is-over', on);

  window.addEventListener('dragenter', (e) => {
    if (!hasFiles(e)) return;
    depth++;
    if (active()) setOver(true);
  });
  window.addEventListener('dragleave', () => {
    depth = Math.max(0, depth - 1);
    if (!depth) setOver(false);
  });
  // Always take over file drops, so a file let go on another step never navigates away from
  // the page and loses the visitor's work; only step 1 accepts it.
  window.addEventListener('dragover', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = active() ? 'copy' : 'none';
  });
  window.addEventListener('drop', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    depth = 0;
    setOver(false);
    if (active()) handleFiles(e.dataTransfer.files);
  });
}

/** `callback(rom)` runs each time a file passes the checks. */
export function initRomStep(callback) {
  onRom = callback;
  romButton.addEventListener('click', () => romInput.click());
  romInput.addEventListener('change', () => {
    handleFiles(romInput.files);
    romInput.value = ''; // so picking the same file again still fires change
  });
  // The whole slot is a tap target for the file picker; the button is its keyboard way in.
  dropzone.addEventListener('click', (e) => {
    if (e.target !== romButton) romInput.click();
  });
  bindWindowDrop();
}

export function focusRomStep() {
  romButton.focus();
}

/** Shown on load when details from an earlier visit were restored. */
export function noteDraftKept() {
  romResult.append(el('p', { class: 'draft-note' }, 'Your details from before are kept. Insert your game to carry on.'));
}

export function resetRomStep() {
  rom = null;
  readToken++;
  romResult.replaceChildren();
  romNext.hidden = true;
  dropzone.classList.remove('is-bad');
}
