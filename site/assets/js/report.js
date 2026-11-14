// The Report button on game.html: a short form in a modal <dialog> (or, where <dialog> is
// missing, a panel under the button) that sends one POST api/reports. game.js imports this
// module the first time the button is pressed, so it costs the game page nothing until then.
// Every outcome the API documents gets plain words, and nothing typed is lost until a report
// has gone through.
import {
  EMAIL_RE, FIELD_LIMITS, HIDDEN_CHARS_RE, REPORT_DETAILS_MAX, REPORT_DETAILS_MIN,
  REPORT_OPTIONAL_DETAILS_REASON, REPORT_REASONS,
} from './contract.js';
import { importDevModule } from './devhooks.js';
import { el, icon, showCount } from './dom.js';
import { CONTACT_EMAIL, mailto } from './site.js';

const API_URL = 'api/reports';

// On localhost, ?stub=report or ?stub=report-<outcome> swaps in a fake API (dev/report-stub.js).
const stubMode = new URLSearchParams(location.search).get('stub') || '';
const stub = stubMode.startsWith('report') ? await importDevModule('report-stub.js') : null;
const apiFetch = stub ? stub.makeReportFetch(stubMode) : (url, init) => fetch(url, init);

const REASON_TEXT = {
  broken: {
    label: 'It doesn’t work',
    note: 'It won’t start, it crashes, or it can’t be played.',
    hint: 'What happened, and where: in the browser or on a Chromatic?',
  },
  not_original: {
    label: 'It isn’t the uploader’s own work',
    note: 'A commercial game, a ROM dump, or someone else’s characters, music or art.',
    hint: 'Whose work is it? A link to the original helps.',
  },
  offensive: {
    label: 'It’s offensive or inappropriate',
    note: 'Hate, harassment, sexual content, or anything else that doesn’t belong here.',
    hint: 'What is it, and where in the game does it show up?',
  },
  other: {
    label: 'Something else',
    note: 'Anything we haven’t listed.',
    hint: 'Tell us what’s wrong.',
  },
};
const NO_REASON_HINT = 'Tell us what you saw.';

// Each answer in plain words, and how the email line under it begins (none: retrying is the fix).
const IF_URGENT = 'If it can’t wait, email ';
const IF_REPEATED = 'If it keeps happening, email ';
const ERROR_TEXT = {
  unknown_game: ['This game isn’t in the library any more, so your report was not sent.', 'If something is still wrong, email '],
  rate_limited: ['You’ve sent the most reports we can take from one connection in a day, so this one was not sent. Thank you for the others.', IF_URGENT],
  queue_full: ['Lots of reports are waiting right now, so we can’t take new ones for the moment.', IF_URGENT],
  too_large: ['Your report is too long to send. Shorten the details and try again.', ''],
  storage_unavailable: ['We couldn’t save your report just now. What you wrote is still here: please try again in a few minutes.', IF_REPEATED],
  internal: ['Something went wrong on our side. What you wrote is still here: please try again in a few minutes.', IF_REPEATED],
};
const NETWORK_TEXT = 'Your report didn’t reach us. Check your internet connection, then try again. What you wrote is still here.';
const UNAVAILABLE_TEXT = 'Reporting is temporarily unavailable, so your report was not sent.';
const UNKNOWN_TEXT = 'Something went wrong and your report was not sent. What you wrote is still here: please try again in a few minutes.';

const CLOSE_ICON = ['M6 6l12 12', 'M18 6 6 18'];
const FIELDS = ['reason', 'details', 'contactEmail'];

let ui = null;

/* ------------------------------------------------------------------ */
/* Building the form, once per page                                    */

function reasonChoice(id) {
  const text = REASON_TEXT[id];
  return el('label', { class: 'report-reason' },
    el('input', { type: 'radio', name: 'reason', value: id, id: `report-reason-${id}` }),
    el('span', { class: 'report-reason-text' },
      el('strong', {}, text.label),
      el('span', {}, text.note)));
}

function build(game, opener) {
  const asDialog = typeof HTMLDialogElement === 'function' && typeof HTMLDialogElement.prototype.showModal === 'function';
  const $ = {};

  $.close = el('button', { type: 'button', class: 'report-close', 'aria-label': 'Close' }, icon(CLOSE_ICON));
  $.reasons = el('fieldset', { class: 'field report-reasons', 'data-field': 'reason', id: 'report-reason', 'aria-describedby': 'report-reason-error' },
    el('legend', { class: 'visually-hidden' }, 'What’s wrong?'),
    el('div', { class: 'report-reason-grid' }, ...REPORT_REASONS.map(reasonChoice)),
    el('p', { class: 'field-error', id: 'report-reason-error' }));

  $.detailsOptional = el('span', { class: 'optional', hidden: true }, ' (optional)');
  $.detailsHint = el('p', { class: 'hint', id: 'report-details-hint' });
  $.details = el('textarea', {
    id: 'report-details', name: 'details', rows: '4', maxlength: String(REPORT_DETAILS_MAX),
    'aria-describedby': 'report-details-hint report-details-count report-details-error',
  });
  $.detailsCount = el('p', { class: 'counter', id: 'report-details-count' });
  $.email = el('input', {
    type: 'email', id: 'report-email', name: 'contactEmail', maxlength: String(FIELD_LIMITS.contactEmail),
    autocomplete: 'email', spellcheck: 'false', 'aria-describedby': 'report-email-hint report-email-error',
  });
  $.honeypot = el('input', { type: 'text', id: 'report-website', name: 'website', tabindex: '-1', autocomplete: 'off' });
  $.problem = el('div', { class: 'submit-error', role: 'alert', tabindex: '-1', hidden: true });
  $.status = el('p', { class: 'visually-hidden', role: 'status', 'aria-live': 'polite' });
  $.send = el('button', { type: 'submit', class: 'btn btn-primary report-send' }, 'Send report');
  $.cancel = el('button', { type: 'button', class: 'btn' }, 'Cancel');

  $.form = el('form', { class: 'report-form', novalidate: true },
    $.reasons,
    el('div', { class: 'field', 'data-field': 'details' },
      el('label', { for: 'report-details' }, 'Details', $.detailsOptional),
      $.detailsHint, $.details, $.detailsCount,
      el('p', { class: 'field-error', id: 'report-details-error' })),
    el('div', { class: 'field', 'data-field': 'contactEmail' },
      el('label', { for: 'report-email' }, 'Your email', el('span', { class: 'optional' }, ' (optional)')),
      el('p', { class: 'hint', id: 'report-email-hint' }, 'Only used to follow up. Never published.'),
      $.email,
      el('p', { class: 'field-error', id: 'report-email-error' })),
    el('div', { class: 'hp', 'aria-hidden': 'true' },
      el('label', { for: 'report-website' }, 'Leave this field empty'), $.honeypot),
    $.problem,
    el('div', { class: 'report-nav' }, $.cancel, $.send));

  $.doneId = el('code', {});
  $.doneNote = el('p', {});
  $.doneClose = el('button', { type: 'button', class: 'btn btn-primary' }, 'Close');
  $.done = el('section', { class: 'report-done', hidden: true, 'aria-labelledby': 'report-done-title' },
    el('p', { class: 'report-lcd', 'aria-hidden': 'true' }, 'Received'),
    el('h2', { id: 'report-done-title', class: 'report-title', tabindex: '-1' }, 'Thanks for telling us'),
    $.doneNote,
    el('p', { class: 'report-id' }, el('span', { class: 'label' }, 'Report number'), $.doneId),
    el('div', { class: 'report-nav' }, $.doneClose));

  $.head = el('div', { class: 'report-head' },
    el('div', {},
      el('p', { class: 'label report-kicker' }, `Report · ${game.title}`),
      el('h2', { id: 'report-title', class: 'report-title', tabindex: '-1' }, 'What’s wrong?')),
    $.close);
  $.intro = el('p', { class: 'report-intro' }, 'A person reads every report, usually within a few days.');

  const inner = el('div', { class: 'report-inner' }, $.head, $.intro, $.form, $.done, $.status);
  const attrs = { class: asDialog ? 'report' : 'report report-inline', 'aria-labelledby': 'report-title' };
  $.root = asDialog ? el('dialog', attrs, inner) : el('section', { ...attrs, hidden: true }, inner);
  if (asDialog) document.body.append($.root);
  else opener.closest('p').after($.root);

  return { game, opener, asDialog, $, touched: new Set(), sending: false, sent: false };
}

/* ------------------------------------------------------------------ */
/* Validation, matching the server's rules                             */

const reasonValue = () => {
  const checked = ui.$.form.querySelector('input[name="reason"]:checked');
  return checked ? checked.value : '';
};
const detailsRequired = () => reasonValue() !== REPORT_OPTIONAL_DETAILS_REASON;

function validate(name) {
  const { $ } = ui;
  if (name === 'reason') return reasonValue() ? '' : 'Pick what’s wrong with the game.';
  if (name === 'details') {
    const v = $.details.value.trim();
    if (detailsRequired() && v.length < REPORT_DETAILS_MIN) {
      return v
        ? `Please add a little more: at least ${REPORT_DETAILS_MIN} characters, so we know what to look for.`
        : `Tell us what’s wrong, in at least ${REPORT_DETAILS_MIN} characters.`;
    }
    if (v.length > REPORT_DETAILS_MAX) return `Keep this to ${REPORT_DETAILS_MAX} characters or fewer. It is ${v.length} now.`;
    if (HIDDEN_CHARS_RE.test(v.normalize('NFC'))) return 'Details contains invisible or unusual characters. Please retype it.';
    return '';
  }
  const email = $.email.value.trim();
  return email && !EMAIL_RE.test(email) ? 'Enter an email address like name@example.com, or leave it empty.' : '';
}

function fieldParts(name) {
  const { $ } = ui;
  if (name === 'reason') return { wrap: $.reasons, input: $.reasons, error: $.reasons.querySelector('.field-error') };
  const input = name === 'details' ? $.details : $.email;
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

function focusField(name) {
  const { $ } = ui;
  if (name === 'reason') ($.form.querySelector('input[name="reason"]:checked') || $.form.querySelector('input[name="reason"]')).focus();
  else fieldParts(name).input.focus();
}

/** The details hint and "(optional)" follow the reason: only "It doesn't work" needs no words. */
function syncReason() {
  const { $ } = ui;
  const reason = reasonValue();
  const required = detailsRequired();
  const hint = reason ? REASON_TEXT[reason].hint : NO_REASON_HINT;
  $.detailsHint.textContent = required ? `${hint} At least ${REPORT_DETAILS_MIN} characters.` : hint;
  $.detailsOptional.hidden = required;
  $.details.required = required;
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
  $.send.textContent = on ? 'Sending report…' : 'Send report';
  $.form.setAttribute('aria-busy', String(on));
  // Whatever comes next (the error box, a field, the thank-you) says the outcome.
  if (on) say('Sending your report…');
  else $.status.textContent = '';
}

function contactLink() {
  const { game } = ui;
  return el('a', { href: mailto(`Report: ${game.title} (${game.slug})`, `Game page: ${location.href}\n\nWhat's wrong:\n`) }, CONTACT_EMAIL);
}

/** The box above the buttons; `contact` begins a line offering the email address instead. */
function showProblem(message, contact = '') {
  const { $ } = ui;
  const parts = [el('p', {}, message)];
  if (contact) parts.push(el('p', {}, contact, contactLink(), ' with a link to this page.'));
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
    focusField(err.field);
    say(`Not sent. ${serverMsg}`);
    return;
  }
  if (code === 'invalid_field') {
    showProblem(serverMsg || 'Something in the report wasn’t accepted. Check it and try again.', IF_REPEATED);
    return;
  }
  if (ERROR_TEXT[code]) {
    showProblem(...ERROR_TEXT[code]);
    return;
  }
  // No reports API behind this deployment (or an older one): say so, with another way to tell us.
  if (status === 404 || status === 405 || status === 501 || code === 'not_found' || code === 'method_not_allowed') {
    showProblem(UNAVAILABLE_TEXT, 'Until it’s back, email ');
    return;
  }
  showProblem(UNKNOWN_TEXT, IF_REPEATED);
}

function requestBody() {
  const { $, game } = ui;
  const body = { slug: game.slug, reason: reasonValue(), details: $.details.value.trim(), website: $.honeypot.value };
  const email = $.email.value.trim();
  if (email) body.contactEmail = email;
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
    focusField(first);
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
  if (res.status === 201 && data && typeof data.id === 'string') showDone(data.id);
  else placeError(res.status, data && data.error);
}

/* ------------------------------------------------------------------ */
/* Done, reset, open and close                                         */

function showDone(id) {
  const { $, game } = ui;
  ui.sent = true;
  $.doneId.textContent = id;
  $.doneNote.textContent = $.email.value.trim()
    ? `A person will look at ${game.title} soon, and will email you if they need to know more.`
    : `A person will look at ${game.title} soon.`;
  $.head.hidden = true;
  $.intro.hidden = true;
  $.form.hidden = true;
  $.done.hidden = false;
  $.root.setAttribute('aria-labelledby', 'report-done-title');
  $.done.querySelector('h2').focus();
  say(`Report sent. Your report number is ${id}.`);
}

/** After a report has gone through, the next one starts from an empty form. */
function reset() {
  const { $ } = ui;
  $.form.reset();
  ui.touched.clear();
  ui.sent = false;
  for (const name of FIELDS) showFieldError(name, '');
  clearProblem();
  syncReason();
  showCount($.detailsCount, 0, REPORT_DETAILS_MAX);
  $.head.hidden = false;
  $.intro.hidden = false;
  $.form.hidden = false;
  $.done.hidden = true;
  $.root.setAttribute('aria-labelledby', 'report-title');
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
  $.form.addEventListener('change', (e) => {
    if (e.target.name !== 'reason') return;
    syncReason();
    check('reason');
    // Switching to "It doesn't work" can make a details error go away, and back again.
    if (ui.touched.has('details')) check('details');
  });
  for (const [name, input] of [['details', $.details], ['contactEmail', $.email]]) {
    input.addEventListener('input', () => {
      ui.touched.add(name);
      if (name === 'details') showCount($.detailsCount, $.details.value.length, REPORT_DETAILS_MAX);
      // Clear an error as soon as it is fixed, without nagging while typing.
      if (fieldParts(name).wrap.classList.contains('has-error')) check(name);
    });
    input.addEventListener('blur', () => { if (ui.touched.has(name)) check(name); });
  }
  if (ui.asDialog) {
    $.root.addEventListener('close', () => ui.opener.focus());
    // A click on the backdrop (the dialog itself, outside .report-inner) closes it too.
    $.root.addEventListener('click', (e) => { if (e.target === $.root) close(); });
  } else {
    $.root.addEventListener('keydown', (e) => { if (e.key === 'Escape') close(); });
  }
}

/** Open the report form for `game`; `opener` is the button that gets focus back on close. */
export function openReport(game, opener) {
  if (!ui) {
    ui = build(game, opener);
    bind();
    syncReason();
  }
  if (ui.sent) reset();
  const { $ } = ui;
  if (ui.asDialog) {
    // <dialog> hands focus back to whatever had it before showModal(). A mouse click does not
    // focus a button in Safari, so focus the button first or it would come back to <body>.
    opener.focus({ preventScroll: true });
    if (!$.root.open) $.root.showModal();
  } else {
    $.root.hidden = false;
    $.root.scrollIntoView({ block: 'nearest' });
  }
  ($.form.querySelector('input[name="reason"]:checked') || $.form.querySelector('input[name="reason"]')).focus();
}
