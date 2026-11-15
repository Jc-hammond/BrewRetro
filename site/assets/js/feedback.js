// The Feedback button in every page's footer: a short form in a modal <dialog> (or, where
// <dialog> is missing, a panel under the button) that sends one POST api/feedback about the site
// itself; a problem with one game goes through that game's Report button instead. site.js
// imports this module the first time the button is pressed, so it costs the pages nothing until
// then. It is built like the report form (report.js): every outcome the API documents gets plain
// words, and nothing typed is lost until the feedback has gone through.
import {
  EMAIL_RE, FEEDBACK_AGENT_MAX, FEEDBACK_DETAILS_MAX, FEEDBACK_KINDS, FEEDBACK_PAGE_MAX, FIELD_LIMITS, HIDDEN_CHARS_RE,
} from './contract.js';
import { importDevModule } from './devhooks.js';
import { el, icon, showCount } from './dom.js';
import { CONTACT_EMAIL, mailto } from './site.js';

const API_URL = 'api/feedback';

// On localhost, ?stub=feedback or ?stub=feedback-<outcome> swaps in a fake API (dev/feedback-stub.js).
const stubMode = new URLSearchParams(location.search).get('stub') || '';
const stub = stubMode.startsWith('feedback') ? await importDevModule('feedback-stub.js') : null;
const apiFetch = stub ? stub.makeFeedbackFetch(stubMode) : (url, init) => fetch(url, init);

// The topics as the chips say them; the worker's FEEDBACK_KIND_WORDS says them the same way.
const KIND_TEXT = { bug: 'Bug', feature: 'Feature request', game: 'Game won’t run', other: 'Something else' };

// Each answer in plain words, and how the email line under it begins (none: retrying is the fix).
const IF_URGENT = 'If it can’t wait, email ';
const IF_REPEATED = 'If it keeps happening, email ';
const ERROR_TEXT = {
  rate_limited: ['You’ve sent the most feedback we can take from one connection in a day, so this wasn’t sent. Thank you for the rest.', IF_URGENT],
  queue_full: ['Lots of feedback is waiting to be read right now, so we can’t take more for the moment.', IF_URGENT],
  too_large: ['Your feedback is too long to send. Shorten it and try again.', ''],
  storage_unavailable: ['We couldn’t save your feedback just now. What you wrote is still here: please try again in a few minutes.', IF_REPEATED],
  internal: ['Something went wrong on our side. What you wrote is still here: please try again in a few minutes.', IF_REPEATED],
};
const CONTEXT_TEXT = 'Your page and browser details weren’t accepted. Untick “Include this page’s address and my browser details”, then send again.';
const NETWORK_TEXT = 'Your feedback didn’t reach us. Check your internet connection, then try again. What you wrote is still here.';
const UNAVAILABLE_TEXT = 'Feedback is temporarily unavailable, so this wasn’t sent.';
const UNKNOWN_TEXT = 'Something went wrong and your feedback wasn’t sent. What you wrote is still here: please try again in a few minutes.';

const CLOSE_ICON = ['M6 6l12 12', 'M18 6 6 18'];
const PLUS_ICON = ['M12 5v14', 'M5 12h14'];
const CHECK_ICON = ['M20 6 9 17l-5-5'];
const FIELDS = ['details', 'contactEmail'];

let ui = null;

/* ------------------------------------------------------------------ */
/* What "this page's address and my browser details" are                */

/**
 * The page's path and query without the #hash (the server refuses one), the browser's own
 * description of itself, the window size and whether the site runs as an installed app. Read
 * when shown and again when sent, so a turned phone sends its new size.
 */
function pageContext() {
  const page = `${location.pathname}${location.search}`.replace(/[^\x21\x22\x24-\x7E]/g, (c) => encodeURIComponent(c));
  const standalone = (typeof matchMedia === 'function' && matchMedia('(display-mode: standalone)').matches)
    || navigator.standalone === true;
  return {
    page: page.slice(0, FEEDBACK_PAGE_MAX),
    userAgent: String(navigator.userAgent || '').slice(0, FEEDBACK_AGENT_MAX),
    viewport: `${Math.round(window.innerWidth)}x${Math.round(window.innerHeight)}`,
    standalone,
  };
}

/** The disclosure under the box: exactly what would be sent, in words. */
function fillContextList() {
  const c = pageContext();
  const row = (k, v) => [el('dt', {}, k), el('dd', {}, v)];
  ui.$.contextList.replaceChildren(
    ...row('Page', el('code', {}, c.page)),
    ...row('Browser', el('code', {}, c.userAgent || 'Not given')),
    ...row('Window', c.viewport.replace('x', ' × ')),
    ...row('Installed app', c.standalone ? 'Yes' : 'No'));
}

/* ------------------------------------------------------------------ */
/* Building the form, once per page                                    */

function kindChip(id) {
  const plus = icon(PLUS_ICON);
  const check = icon(CHECK_ICON);
  plus.setAttribute('class', 'is-plus');
  check.setAttribute('class', 'is-check');
  const chip = el('button', { type: 'button', class: 'chip feedback-chip', 'aria-pressed': 'false', 'data-kind': id },
    plus, check, KIND_TEXT[id]);
  chip.addEventListener('click', () => {
    chip.setAttribute('aria-pressed', String(chip.getAttribute('aria-pressed') !== 'true'));
  });
  return el('li', {}, chip);
}

function build(opener) {
  const asDialog = typeof HTMLDialogElement === 'function' && typeof HTMLDialogElement.prototype.showModal === 'function';
  const $ = {};

  $.close = el('button', { type: 'button', class: 'report-close', 'aria-label': 'Close' }, icon(CLOSE_ICON));
  $.kinds = el('fieldset', { class: 'feedback-kinds' },
    el('legend', { class: 'visually-hidden' }, 'What’s it about? (optional, pick any)'),
    el('ul', { class: 'chips chips-wrap' }, ...FEEDBACK_KINDS.map(kindChip)));

  $.details = el('textarea', {
    id: 'feedback-details', name: 'details', rows: '4', maxlength: String(FEEDBACK_DETAILS_MAX), required: true,
    placeholder: 'Share details (required)', 'aria-describedby': 'feedback-details-count feedback-details-error',
  });
  $.detailsCount = el('p', { class: 'counter', id: 'feedback-details-count' });
  $.withContext = el('input', { type: 'checkbox', id: 'feedback-context', name: 'context', checked: true });
  $.contextList = el('dl', { class: 'feedback-context-list' });
  $.contextMore = el('details', { class: 'fine-print feedback-context-more' },
    el('summary', {}, 'What’s included'), $.contextList);
  $.email = el('input', {
    type: 'email', id: 'feedback-email', name: 'contactEmail', maxlength: String(FIELD_LIMITS.contactEmail),
    autocomplete: 'email', spellcheck: 'false', 'aria-describedby': 'feedback-email-error',
  });
  $.honeypot = el('input', { type: 'text', id: 'feedback-website', name: 'website', tabindex: '-1', autocomplete: 'off' });
  $.problem = el('div', { class: 'submit-error', role: 'alert', tabindex: '-1', hidden: true });
  $.status = el('p', { class: 'visually-hidden', role: 'status', 'aria-live': 'polite' });
  $.send = el('button', { type: 'submit', class: 'btn btn-primary report-send' }, 'Send feedback');
  $.cancel = el('button', { type: 'button', class: 'btn' }, 'Cancel');

  $.form = el('form', { class: 'report-form feedback-form', novalidate: true },
    $.kinds,
    el('div', { class: 'field', 'data-field': 'details' },
      el('label', { for: 'feedback-details', class: 'visually-hidden' }, 'Details'),
      $.details, $.detailsCount,
      el('p', { class: 'field-error', id: 'feedback-details-error' })),
    el('div', { class: 'field feedback-context' },
      el('div', { class: 'field-check' }, $.withContext,
        el('label', { for: 'feedback-context' }, 'Include this page’s address and my browser details')),
      $.contextMore),
    el('div', { class: 'field', 'data-field': 'contactEmail' },
      el('label', { for: 'feedback-email' }, 'Email, if you’d like a reply', el('span', { class: 'optional' }, ' (optional)')),
      $.email,
      el('p', { class: 'field-error', id: 'feedback-email-error' })),
    el('div', { class: 'hp', 'aria-hidden': 'true' },
      el('label', { for: 'feedback-website' }, 'Leave this field empty'), $.honeypot),
    $.problem,
    // The divider, who reads it, and the buttons stay in view while the fields scroll on a short screen.
    el('div', { class: 'feedback-foot' },
      el('p', { class: 'feedback-note' }, 'Feedback goes to the one person who runs Brew Retro. Don’t include anything private.'),
      el('div', { class: 'report-nav' }, $.cancel, $.send)));

  $.doneNote = el('p', {});
  $.doneClose = el('button', { type: 'button', class: 'btn btn-primary' }, 'Close');
  $.done = el('section', { class: 'report-done', hidden: true, 'aria-labelledby': 'feedback-done-title' },
    el('p', { class: 'report-lcd', 'aria-hidden': 'true' }, 'Received'),
    el('h2', { id: 'feedback-done-title', class: 'report-title', tabindex: '-1' }, 'Thanks for the feedback'),
    $.doneNote,
    el('div', { class: 'report-nav' }, $.doneClose));

  $.head = el('div', { class: 'report-head feedback-head' },
    el('h2', { id: 'feedback-title', class: 'report-title', tabindex: '-1' }, 'Share feedback'),
    $.close);

  const inner = el('div', { class: 'report-inner' }, $.head, $.form, $.done, $.status);
  const attrs = { class: asDialog ? 'report feedback' : 'report report-inline feedback', 'aria-labelledby': 'feedback-title' };
  $.root = asDialog ? el('dialog', attrs, inner) : el('section', { ...attrs, hidden: true }, inner);
  if (asDialog) document.body.append($.root);
  else opener.closest('p').after($.root);

  return { opener, asDialog, $, touched: new Set(), sending: false, sent: false };
}

/* ------------------------------------------------------------------ */
/* Validation, matching the server's rules                             */

function validate(name) {
  const { $ } = ui;
  if (name === 'details') {
    const v = $.details.value.trim();
    if (!v) return 'Tell us what’s on your mind first.';
    if (v.length > FEEDBACK_DETAILS_MAX) return `Keep this to ${FEEDBACK_DETAILS_MAX} characters or fewer. It is ${v.length} now.`;
    if (HIDDEN_CHARS_RE.test(v.normalize('NFC'))) return 'Your feedback contains invisible or unusual characters. Please retype it.';
    return '';
  }
  const email = $.email.value.trim();
  return email && !EMAIL_RE.test(email) ? 'Enter an email address like name@example.com, or leave it empty.' : '';
}

function fieldParts(name) {
  const input = name === 'details' ? ui.$.details : ui.$.email;
  const wrap = input.closest('.field');
  return { wrap, input, error: wrap.querySelector('.field-error') };
}

/** Show (or with '' clear) a field's error, marking it invalid for assistive tech. */
function showFieldError(name, message) {
  const { wrap, input, error } = fieldParts(name);
  error.textContent = message;
  wrap.classList.toggle('has-error', Boolean(message));
  if (message) input.setAttribute('aria-invalid', 'true');
  else input.removeAttribute('aria-invalid');
}

function check(name) {
  const message = validate(name);
  showFieldError(name, message);
  return message;
}

/* ------------------------------------------------------------------ */
/* Sending                                                             */

function say(text) {
  // Clearing first makes a repeated message be read again.
  ui.$.status.textContent = '';
  setTimeout(() => { ui.$.status.textContent = text; }, 30);
}

function setSending(on) {
  const { $ } = ui;
  ui.sending = on;
  $.send.toggleAttribute('aria-disabled', on);
  $.send.classList.toggle('is-sending', on);
  $.send.textContent = on ? 'Sending…' : 'Send feedback';
  $.form.setAttribute('aria-busy', String(on));
  // Whatever comes next (the error box, a field, the thank-you) says the outcome.
  if (on) say('Sending your feedback…');
  else $.status.textContent = '';
}

function contactLink() {
  const page = `${location.origin}${location.pathname}${location.search}`;
  return el('a', { href: mailto('Feedback about Brew Retro', `Page: ${page}\n\n`) }, CONTACT_EMAIL);
}

/** The box above the buttons; `contact` begins a line offering the email address instead. */
function showProblem(message, contact = '') {
  const { $ } = ui;
  const parts = [el('p', {}, message)];
  if (contact) parts.push(el('p', {}, contact, contactLink(), '.'));
  $.problem.replaceChildren(...parts);
  $.problem.hidden = false;
  $.problem.focus();
}

function clearProblem() {
  ui.$.problem.hidden = true;
  ui.$.problem.replaceChildren();
}

function placeError(status, err) {
  const code = err && typeof err.code === 'string' ? err.code : '';
  const serverMsg = err && typeof err.message === 'string' ? err.message : '';
  if (code === 'invalid_field' && FIELDS.includes(err.field)) {
    showFieldError(err.field, serverMsg || 'Check this and try again.');
    fieldParts(err.field).input.focus();
    say(`Not sent. ${serverMsg}`);
    return;
  }
  if (code === 'invalid_field' && err.field === 'context') {
    showProblem(CONTEXT_TEXT);
    return;
  }
  if (code === 'invalid_field') {
    showProblem(serverMsg || 'Something in your feedback wasn’t accepted. Check it and try again.', IF_REPEATED);
    return;
  }
  if (ERROR_TEXT[code]) {
    showProblem(...ERROR_TEXT[code]);
    return;
  }
  // No feedback API behind this deployment (or an older one): say so, with another way to tell us.
  if (status === 404 || status === 405 || status === 501 || code === 'not_found' || code === 'method_not_allowed') {
    showProblem(UNAVAILABLE_TEXT, 'Until it’s back, email ');
    return;
  }
  showProblem(UNKNOWN_TEXT, IF_REPEATED);
}

function requestBody() {
  const { $ } = ui;
  const kinds = [...$.kinds.querySelectorAll('[aria-pressed="true"]')].map((b) => b.dataset.kind);
  const body = { kinds, details: $.details.value.trim(), website: $.honeypot.value };
  const email = $.email.value.trim();
  if (email) body.contactEmail = email;
  if ($.withContext.checked) body.context = pageContext();
  return JSON.stringify(body);
}

async function send(e) {
  e.preventDefault();
  if (ui.sending) return;
  clearProblem();
  let first = '';
  for (const name of FIELDS) {
    ui.touched.add(name);
    if (check(name) && !first) first = name;
  }
  if (first) {
    fieldParts(first).input.focus();
    return;
  }
  setSending(true);
  let res;
  try {
    res = await apiFetch(API_URL, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: requestBody() });
  } catch {
    setSending(false);
    showProblem(NETWORK_TEXT);
    return;
  }
  let data = null;
  try { data = await res.json(); } catch { data = null; }
  setSending(false);
  if (res.status === 201 && data && typeof data.id === 'string') showDone();
  else placeError(res.status, data && data.error);
}

/* ------------------------------------------------------------------ */
/* Done, reset, open and close                                         */

function showDone() {
  const { $ } = ui;
  ui.sent = true;
  $.doneNote.textContent = $.email.value.trim()
    ? 'The person who runs Brew Retro reads every message, and will email you if there’s something to say.'
    : 'The person who runs Brew Retro reads every message.';
  $.head.hidden = true;
  $.form.hidden = true;
  $.done.hidden = false;
  $.root.setAttribute('aria-labelledby', 'feedback-done-title');
  $.done.querySelector('h2').focus();
  say('Feedback sent. Thank you.');
}

/** After feedback has gone through, the next one starts from an empty form. */
function reset() {
  const { $ } = ui;
  $.form.reset();
  for (const chip of $.kinds.querySelectorAll('[aria-pressed]')) chip.setAttribute('aria-pressed', 'false');
  ui.touched.clear();
  ui.sent = false;
  for (const name of FIELDS) showFieldError(name, '');
  clearProblem();
  showCount($.detailsCount, 0, FEEDBACK_DETAILS_MAX);
  $.head.hidden = false;
  $.form.hidden = false;
  $.done.hidden = true;
  $.root.setAttribute('aria-labelledby', 'feedback-title');
}

function close() {
  if (ui.asDialog) ui.$.root.close(); // the close event puts focus back
  else {
    ui.$.root.hidden = true;
    ui.opener.focus();
  }
}

function bind() {
  const { $ } = ui;
  $.form.addEventListener('submit', send);
  $.close.addEventListener('click', close);
  $.cancel.addEventListener('click', close);
  $.doneClose.addEventListener('click', close);
  $.contextMore.addEventListener('toggle', () => { if ($.contextMore.open) fillContextList(); });
  for (const [name, input] of [['details', $.details], ['contactEmail', $.email]]) {
    input.addEventListener('input', () => {
      ui.touched.add(name);
      if (name === 'details') showCount($.detailsCount, $.details.value.length, FEEDBACK_DETAILS_MAX);
      // Clear an error as soon as it is fixed, without nagging while typing.
      if (fieldParts(name).wrap.classList.contains('has-error')) check(name);
    });
    // An empty box is only an error once Send was pressed; leaving it empty to close is fine.
    input.addEventListener('blur', () => {
      if (ui.touched.has(name) && (name !== 'details' || $.details.value.trim())) check(name);
    });
  }
  if (ui.asDialog) {
    $.root.addEventListener('close', () => ui.opener.focus());
    // A click on the backdrop (the dialog itself, outside .report-inner) closes it too.
    $.root.addEventListener('click', (e) => { if (e.target === $.root) close(); });
  } else {
    $.root.addEventListener('keydown', (e) => { if (e.key === 'Escape') close(); });
  }
}

/** Open the feedback form; `opener` is the button that gets focus back on close. */
export function openFeedback(opener) {
  if (!ui) {
    ui = build(opener);
    bind();
  }
  ui.opener = opener;
  if (ui.sent) reset();
  const { $ } = ui;
  if ($.contextMore.open) fillContextList();
  if (ui.asDialog) {
    // <dialog> hands focus back to whatever had it before showModal(). A mouse click does not
    // focus a button in Safari, so focus the button first or it would come back to <body>.
    opener.focus({ preventScroll: true });
    if (!$.root.open) $.root.showModal();
  } else {
    $.root.hidden = false;
    $.root.scrollIntoView({ block: 'nearest' });
  }
  $.details.focus();
}
