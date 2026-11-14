// Small pieces every admin view uses: the status line, the confirm dialog, buttons that show
// work in progress, and how times are written. Submitted text only ever goes in as text.
import { el } from '../assets/js/dom.js';

const statusLine = document.getElementById('status');
const view = document.getElementById('view');
const dialog = document.getElementById('confirm');

let keepStatus = false;

/** One line at the top of the page: `kind` is 'ok', 'bad' or 'busy' (or '' to clear). */
export function setStatus(text, kind = '') {
  statusLine.textContent = text;
  statusLine.dataset.kind = kind;
  keepStatus = false;
}

/** The outcome of an action that then moves to another view: it stays for that one view. */
export function setStatusAndGo(text, hash) {
  setStatus(text, 'ok');
  keepStatus = true;
  location.hash = hash;
}

/** A new view starts with an empty status line, unless an action just reported into it. */
export function newViewStatus() {
  if (!keepStatus) setStatus('');
  keepStatus = false;
}

/** Replace the view with `nodes`; its first heading takes focus so keyboard and screen-reader users land there. */
export function showView(...nodes) {
  view.replaceChildren(...nodes);
  view.hidden = false;
  const heading = view.querySelector('h1, h2');
  if (heading) {
    heading.tabIndex = -1;
    heading.focus({ preventScroll: false });
  }
}

/** "Loading…" in the view while something is fetched. */
export function showLoading(what) {
  view.replaceChildren(el('p', { class: 'admin-empty', 'aria-busy': 'true' }, `Loading ${what}…`));
  view.hidden = false;
}

export function emptyState(title, text) {
  return el('div', { class: 'state' }, el('p', { class: 'state-lcd' }, 'Empty'), el('h2', {}, title), el('p', {}, text));
}

/** A failed load, said plainly, with a way to try again. */
export function failureState(err, retry) {
  const again = el('button', { type: 'button', class: 'btn' }, 'Try again');
  again.addEventListener('click', retry);
  return el('div', { class: 'state' }, el('p', { class: 'state-lcd' }, 'Error'), el('h2', {}, 'That didn’t load'),
    el('p', {}, err.message), el('div', { class: 'actions' }, again));
}

/**
 * Ask before doing something that cannot be undone. Resolves true when confirmed. Without
 * <dialog> support, falls back to the browser's own confirm().
 */
export function confirmAction(title, text, okLabel) {
  if (typeof dialog.showModal !== 'function') return Promise.resolve(window.confirm(`${title}\n\n${text}`));
  document.getElementById('confirm-title').textContent = title;
  document.getElementById('confirm-text').textContent = text;
  document.getElementById('confirm-ok').textContent = okLabel;
  dialog.returnValue = '';
  dialog.showModal();
  document.getElementById('confirm-cancel').focus(); // the safe choice is the default
  return new Promise((resolve) => {
    dialog.addEventListener('close', () => resolve(dialog.returnValue === 'ok'), { once: true });
  });
}

/**
 * Runs `work` with `button` pressed down and saying `busyLabel`, and every other action button
 * in `group` disabled, so nothing is sent twice. Restores them afterwards.
 */
export async function whileBusy(button, busyLabel, group, work) {
  const label = button.textContent;
  const buttons = [...group.querySelectorAll('button')];
  for (const b of buttons) b.disabled = true;
  button.classList.add('is-sending');
  button.textContent = busyLabel;
  try {
    return await work();
  } finally {
    button.classList.remove('is-sending');
    button.textContent = label;
    for (const b of buttons) b.disabled = false;
  }
}

/** An ISO timestamp in the reader's own time: "13 Nov 2026, 22:10". */
export function formatTime(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return 'Unknown';
  return d.toLocaleString(undefined, { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
}

/** Today in the reader's own time zone, as YYYY-MM-DD: the date review.py would use. */
export function localDay() {
  const d = new Date();
  return [d.getFullYear(), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0')].join('-');
}

/** A link to an address someone submitted: https only (the server enforces it), opened without a referrer. */
export function outLink(url) {
  if (typeof url !== 'string' || !url.startsWith('https://')) return url ? String(url) : '—';
  return el('a', { href: url, target: '_blank', rel: 'noopener noreferrer nofollow' }, url);
}

/** A <dl class="facts"> from [label, value] pairs; values are text or nodes, empty ones skipped. */
export function facts(pairs) {
  const dl = el('dl', { class: 'facts' });
  for (const [label, value] of pairs) {
    if (value === undefined || value === null || value === '') continue;
    dl.append(el('dt', {}, label), el('dd', {}, value));
  }
  return dl;
}
