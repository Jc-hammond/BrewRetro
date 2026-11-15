// Sending, from step 4 of upload.html: one multipart POST to api/submissions. Every answer the
// API can give is turned into plain words and into the place it belongs (a field, the ROM, the
// cover, or the send box), so upload.js can put each message next to the thing it is about.
import { MAX_SLUG_LENGTH } from './contract.js';
import { importDevModule } from './devhooks.js';
import { el } from './dom.js';
import { formatBytes } from './format.js';
import { CONTACT_EMAIL, mailto } from './site.js';
import { FIELDS } from './upload-details.js';

const API_URL = 'api/submissions';
// The same upload for a signed-in admin, which has no daily limit. The sign-in cookie exists only
// on the admin site and only under api/admin, so this is tried when the daily limit refuses.
const ADMIN_API_URL = 'api/admin/submissions';

// On localhost, ?stub=<code> swaps in a fake API (see dev/upload-stub.js).
const params = new URLSearchParams(location.search);
const stub = params.has('stub') ? await importDevModule('upload-stub.js') : null;
const apiFetch = stub ? stub.makeStubFetch(params) : (url, init) => fetch(url, init);

const $ = (id) => document.getElementById(id);
const form = $('details-form');
const submitButton = $('submit-button');
const submitError = $('submit-error');
const submitStatus = $('submit-status');

let sending = false;
export const isSending = () => sending;

const ERROR_TEXT = {
  too_large: 'Your files are too big to send together. The ROM can be at most 2 MB.',
  rate_limited: 'You have sent the most submissions allowed for one day. Please try again tomorrow.',
  duplicate: 'This exact ROM is already in the library or waiting for review. If you have changed your game, submit the new build.',
  queue_full: 'Lots of games are waiting for review right now, so we are not taking new ones for the moment. Please try again in a few days.',
  storage_unavailable: 'We could not save your submission just now. Nothing was lost on this page: please try again in a few minutes.',
  internal: 'Something went wrong on our side. Your details are still here: please try again in a few minutes.',
};

function contactLine(prefix) {
  return el('p', {}, prefix, el('a', { href: mailto('Brew Retro submission') }, CONTACT_EMAIL), '.');
}

/** The error box above the send button; `focusBox: false` when focus goes somewhere else. */
export function showSubmitError(message, { contact = false, focusBox = true } = {}) {
  const parts = [el('p', {}, message)];
  if (contact) parts.push(contactLine('If it keeps happening, email '));
  submitError.replaceChildren(...parts);
  submitError.hidden = false;
  if (focusBox) submitError.focus();
}

export function clearSubmitError() {
  submitError.hidden = true;
  submitError.replaceChildren();
}

function showUnavailable() {
  submitError.replaceChildren(
    el('p', {}, 'Uploads are temporarily unavailable, so your game was not sent. Please try again later.'),
    contactLine('If you would rather not wait, email your game to '),
  );
  submitError.hidden = false;
  submitError.focus();
}

/**
 * Where an API error belongs: `{ field, message }` for one of the details, `{ rom: message }`,
 * `{ cover: message }`, or null once it has been shown in the send box.
 */
function placeApiError(status, err) {
  const code = err && typeof err.code === 'string' ? err.code : '';
  const serverMsg = err && typeof err.message === 'string' ? err.message : '';

  if (code === 'invalid_field') {
    if (FIELDS.includes(err.field)) return { field: err.field, message: serverMsg || 'Check this field.' };
    showSubmitError(serverMsg || 'Some of the details were not accepted. Check them and try again.');
    return null;
  }
  // The moderation answers carry the server's own words, which never repeat the refused text.
  if (code === 'content_rejected') {
    const message = serverMsg || 'Please choose different wording.';
    if (err.field === 'rom') return { rom: message };
    if (FIELDS.includes(err.field)) return { field: err.field, message };
    showSubmitError(message);
    return null;
  }
  if (code === 'rom_banned') {
    return { rom: serverMsg || 'This ROM was removed from the library and can’t be submitted again.' };
  }
  if (code === 'invalid_rom') {
    return { rom: `The ROM was not accepted: ${serverMsg || 'it does not meet the rules.'} Choose a different file.` };
  }
  if (code === 'duplicate') return { rom: ERROR_TEXT.duplicate };
  if (code === 'invalid_cover') {
    return { cover: `The cover was not accepted: ${serverMsg || 'it does not meet the rules.'} Print it again.` };
  }
  if (ERROR_TEXT[code]) {
    showSubmitError(ERROR_TEXT[code], { contact: code === 'internal' || code === 'storage_unavailable' });
    return null;
  }
  // No API behind this deployment (or an old one): say so rather than "something went wrong".
  if (status === 404 || status === 405 || status === 501 || code === 'not_found' || code === 'method_not_allowed') {
    showUnavailable();
    return null;
  }
  showSubmitError('Something went wrong and your game was not sent. Your details are still here: please try again in a few minutes.', { contact: true });
  return null;
}

/** The button says what is happening; the status line says it to screen readers. */
function setSending(label) {
  sending = Boolean(label);
  submitButton.toggleAttribute('aria-disabled', sending);
  submitButton.classList.toggle('is-sending', sending);
  submitButton.textContent = label || 'Send for review';
  form.setAttribute('aria-busy', String(sending));
  submitStatus.textContent = label;
}

/** A file name for the ROM part, from the title: "Pocket Snake!" -> "pocket-snake". */
function slugify(s) {
  const slug = s.normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase()
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, MAX_SLUG_LENGTH).replace(/-+$/, '');
  return slug || 'game';
}

/**
 * Send the submission. Resolves to `{ id }`, or to `{ problem }` where `problem` is what
 * placeApiError returned (null when the send box already says what went wrong).
 */
export async function sendSubmission({ romBytes, coverBytes, meta, honeypot }) {
  const fd = new FormData();
  fd.append('rom', new File([romBytes], `${slugify(meta.title)}.gbc`, { type: 'application/octet-stream' }));
  fd.append('cover', new File([coverBytes], 'cover.png', { type: 'image/png' }));
  fd.append('meta', JSON.stringify(meta));
  fd.append('website', honeypot);

  setSending(`Sending ${formatBytes(romBytes.length + coverBytes.length)}…`);
  let res;
  try {
    res = await apiFetch(API_URL, { method: 'POST', body: fd });
  } catch {
    setSending('');
    showSubmitError('Your game did not reach us. Check your internet connection, then try again. Your details are still here.');
    return { problem: null };
  }
  let data = null;
  try { data = await res.json(); } catch { data = null; }
  if (res.status === 429 && !stub) {
    // Anyone who is not a signed-in admin gets a refusal here, and is told about the limit.
    try {
      const again = await fetch(ADMIN_API_URL, { method: 'POST', body: fd });
      const body = await again.json();
      if (again.status === 201 && body && typeof body.id === 'string') { res = again; data = body; }
    } catch { /* keep the first answer */ }
  }
  setSending('');

  if (res.status === 201 && data && typeof data.id === 'string') return { id: data.id };
  return { problem: placeApiError(res.status, data && data.error) };
}
