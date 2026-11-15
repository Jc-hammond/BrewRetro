// Pieces every admin view uses: the toast, swapping views, the LCD-style states, the confirm
// dialog, buttons that show work in progress, and how times are written. Submitted text only
// ever goes in as text (el() makes text nodes).
import { el } from '../assets/js/dom.js';

const toast = document.getElementById('status');
const view = document.getElementById('view');
const dialog = document.getElementById('confirm');

export const plural = (n, word, many = `${word}s`) => `${n} ${n === 1 ? word : many}`;

// ---- the toast: what just happened, or is happening ----

const OK_TOAST_MS = 9000;
let hideTimer = 0;

/**
 * One message in the toast at the top of the page. `kind` is 'ok', 'bad' or 'busy' ('' clears).
 * `content` is text or nodes. Good news fades after a few seconds (not while the pointer or focus
 * is on it); problems stay until closed or replaced.
 */
export function setStatus(content, kind = '') {
  clearTimeout(hideTimer);
  const parts = Array.isArray(content) ? content : [content];
  if (!kind || !parts.some((p) => p)) {
    toast.replaceChildren();
    toast.dataset.kind = '';
    return;
  }
  const close = el('button', { type: 'button', class: 'toast-close', 'aria-label': 'Close message' }, '×');
  close.addEventListener('click', () => setStatus(''));
  // (replaceChildren would write a null out as the text "null", so a busy toast leaves Close out.)
  toast.replaceChildren(el('span', { class: 'toast-lcd', 'aria-hidden': 'true' }, { ok: 'OK', bad: 'ERR', busy: '···' }[kind]),
    el('p', { class: 'toast-text' }, ...parts), ...(kind === 'busy' ? [] : [close]));
  toast.dataset.kind = kind;
  if (kind === 'ok') scheduleHide();
}

function scheduleHide() {
  clearTimeout(hideTimer);
  hideTimer = setTimeout(() => {
    if (toast.matches(':hover, :focus-within')) scheduleHide();
    else setStatus('');
  }, OK_TOAST_MS);
}

/** A new view keeps good news (it often reports what led there) and drops stale problems. */
export function newViewStatus() {
  if (toast.dataset.kind !== 'ok') setStatus('');
}

// ---- views ----

/** Replace the view with `nodes`; its first heading takes focus so keyboard and screen-reader users land there. */
export function showView(...nodes) {
  view.replaceChildren(...nodes);
  view.hidden = false;
  view.removeAttribute('aria-busy');
  const heading = view.querySelector('h1');
  if (heading) {
    heading.tabIndex = -1;
    heading.focus({ preventScroll: true });
  }
  window.scrollTo(0, 0);
}

let viewTicket = 0;

/**
 * Starts a view with a placeholder in its final shape, so nothing jumps when the data arrives.
 * Returns live(): false once another view has started, so a slow answer never paints over it.
 */
export function startView(...nodes) {
  const mine = ++viewTicket;
  view.replaceChildren(...nodes);
  view.hidden = false;
  view.setAttribute('aria-busy', 'true');
  return () => mine === viewTicket;
}

/** Empties and hides the view (signed out); anything still loading is dropped. */
export function clearView() {
  viewTicket++;
  view.replaceChildren();
  view.hidden = true;
}

/** A blank text bar for skeletons; `w` is a CSS width. */
export const bar = (w, cls = '') => el('span', { class: `bar ${cls}`.trim(), style: `width:${w}`, 'aria-hidden': 'true' });

/**
 * A small LCD readout and one line under it: empty, all-clear and error states. The readout is the
 * state's name (it is read out too), so the line only adds what to know or do next.
 */
export function lcdState(lcd, text, ...actions) {
  return el('div', { class: 'state' }, el('p', { class: 'state-lcd' }, lcd),
    text ? el('p', {}, text) : null, actions.length ? el('div', { class: 'actions' }, ...actions) : null);
}

/** A failed load, said plainly, with a way to try again. */
export function failureState(err, retry) {
  const again = el('button', { type: 'button', class: 'btn btn-primary' }, 'Try again');
  again.addEventListener('click', retry);
  return lcdState(err && err.code === 'network' ? 'No signal' : 'Error', err ? err.message : '', again);
}

// ---- the confirm dialog ----

/**
 * Ask before an action. `tone` is 'primary' (the confirm button takes focus, so Enter goes ahead)
 * or 'danger' (Cancel takes focus: the safe choice is the default). The title asks the question,
 * `text` says the consequences, `ok` names the action. `field`, optional, adds one text input
 * ({ label, value, max }). `check`, optional, adds one checkbox, unticked ({ label, ok, field }):
 * ticking it shows its own `field` and renames the button to its `ok`. Resolves to null when
 * cancelled, else { value, checked }.
 */
export function confirmAction({ title, text, ok, tone = 'danger', field = null, check = null }) {
  if (typeof dialog.showModal !== 'function') {
    return Promise.resolve(window.confirm(`${title}\n\n${text}`) ? { value: field ? field.value || '' : '', checked: false } : null);
  }
  const okButton = document.getElementById('confirm-ok');
  document.getElementById('confirm-title').textContent = title;
  document.getElementById('confirm-text').textContent = text;
  okButton.textContent = ok;
  okButton.className = `btn ${tone === 'danger' ? 'btn-danger' : 'btn-primary'}`;
  const slot = document.getElementById('confirm-field');
  let input = null;
  let box = null;
  const textField = (f) => {
    input = el('input', { type: 'text', id: 'confirm-input', maxlength: String(f.max), autocomplete: 'off' });
    input.value = f.value || '';
    // Enter in the field means "go ahead" (the form's first button is Cancel, which Enter would pick).
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.isComposing) {
        e.preventDefault();
        dialog.close('ok');
      }
    });
    return el('div', { class: 'field' },
      el('label', { for: 'confirm-input' }, f.label, ' ', el('span', { class: 'optional' }, '(optional)')), input);
  };
  if (check) {
    box = el('input', { type: 'checkbox', id: 'confirm-check' });
    const note = check.field ? textField(check.field) : null;
    if (note) note.hidden = true;
    box.addEventListener('change', () => {
      if (note) note.hidden = !box.checked;
      okButton.textContent = box.checked && check.ok ? check.ok : ok;
    });
    slot.replaceChildren(el('div', { class: 'field field-check' }, box, el('label', { for: 'confirm-check' }, check.label)), note);
  } else if (field) {
    slot.replaceChildren(textField(field));
  } else {
    slot.replaceChildren();
  }
  dialog.returnValue = '';
  dialog.showModal();
  (tone === 'danger' ? document.getElementById('confirm-cancel') : okButton).focus();
  return new Promise((resolve) => {
    dialog.addEventListener('close', () => resolve(dialog.returnValue === 'ok'
      ? { value: input && !(box && !box.checked) ? input.value.trim() : '', checked: box ? box.checked : false }
      : null), { once: true });
  });
}

/**
 * Runs `work` with `button` pressed down and saying `busyLabel`, and every other button in
 * `group` disabled, so nothing is sent twice. Restores them afterwards.
 */
export async function whileBusy(button, busyLabel, group, work) {
  const label = [...button.childNodes];
  const buttons = [...group.querySelectorAll('button')];
  for (const b of buttons) b.disabled = true;
  button.classList.add('is-sending');
  button.replaceChildren(busyLabel);
  try {
    return await work();
  } finally {
    button.classList.remove('is-sending');
    button.replaceChildren(...label);
    for (const b of buttons) b.disabled = false;
  }
}

// ---- times, links, fact lists ----

/** An ISO timestamp in the reader's own time and format: "13 Nov 2026, 22:10" or "Nov 13, 2026, 1:22 AM". */
function formatTime(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return 'Unknown';
  return d.toLocaleString(undefined, { day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit' });
}

/** How long ago `iso` was, in words: "just now", "5 minutes ago", "3 hours ago", "2 days ago". */
export function agoWords(iso, nowMs = Date.now()) {
  const ms = nowMs - new Date(iso).getTime();
  if (!Number.isFinite(ms)) return 'at an unknown time';
  const min = Math.floor(ms / 60000);
  if (min < 1) return 'just now';
  if (min < 60) return `${plural(min, 'minute')} ago`;
  const hours = Math.floor(min / 60);
  if (hours < 48) return `${plural(hours, 'hour')} ago`;
  return `${plural(Math.floor(hours / 24), 'day')} ago`;
}

/**
 * A <time> saying when, "sent 5 minutes ago", with the exact time as its tooltip: every view
 * writes times this one way, so the exact time is never shown beside it as well.
 */
export function timeAgo(iso, verb = 'sent') {
  return el('time', { datetime: iso || '', title: formatTime(iso) }, `${verb} ${agoWords(iso)}`);
}

/** Today in the reader's own time zone, as YYYY-MM-DD: the date review.py would use. */
export function localDay() {
  const d = new Date();
  return [d.getFullYear(), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0')].join('-');
}

/** A link to an address someone submitted: https only (the server enforces it), opened without a referrer. */
export function outLink(url) {
  if (typeof url !== 'string' || !url.startsWith('https://')) return url ? String(url) : '—';
  return el('a', { href: url, target: '_blank', rel: 'noopener noreferrer nofollow', class: 'out-link' }, url);
}

/**
 * A <dl class="sheet-list"> from rows: [label, value, { flagged, id }]. Values are text or nodes;
 * empty ones show as a quiet dash so every field is accounted for.
 */
export function sheetList(rows) {
  const dl = el('dl', { class: 'sheet-list' });
  for (const [label, value, opts = {}] of rows) {
    const empty = value === undefined || value === null || value === '';
    const row = el('div', { class: `sheet-row${opts.flagged ? ' is-flagged' : ''}`, id: opts.id || null },
      el('dt', {}, label), el('dd', {}, opts.flagged || null, empty ? el('span', { class: 'none' }, el('span', { 'aria-hidden': 'true' }, '—'), el('span', { class: 'visually-hidden' }, 'none')) : value));
    dl.append(row);
  }
  return dl;
}
