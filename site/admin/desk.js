// The review desk: one waiting game at a time. The game itself in the handheld, beside a fact
// sheet grouped by who sees it; anything flagged called out on top and marked where it appears;
// a sticky decision bar. After a decision the desk moves on to the next waiting game by itself.
import { el } from '../assets/js/dom.js';
import { colourSupport, formatSizeShort, tagLabel } from '../assets/js/format.js';
import { ApiFailure, coverUrl, request } from './api.js';
import { cartridge } from './cartridge.js';
import { decisionBar, urlNameField } from './decide.js';
import { FIELD_WORDS, fieldRowId, flagMark, flagWord } from './flags.js';
import { isGone } from './gone.js';
import { setViewKeys } from './keys.js';
import { handheld } from './player.js';
import { loadQueue } from './queue.js';
import { bar, failureState, lcdState, outLink, plural, setStatus, sheetList, showView, startView, timeAgo } from './ui.js';

const CHECKLIST = [ // as review.py's REVIEW_CHECKLIST
  'Play it: it boots and is a real game.',
  'The cover is appropriate.',
  'The title, description and other text are fine.',
  'The links go where they say.',
  'It is the uploader’s own work (not someone else’s game, characters, music or art).',
];

const deskHref = (s) => `#submission/${encodeURIComponent(s.id)}`;

/** "‹ Previous" / "Next ›": a link, or a disabled-looking span at either end of the queue. */
function stepLink(target, word, key, rel) {
  const label = el('span', { class: 'step-word' }, word); // only the arrow on phones; still read out
  const arrow = el('span', { 'aria-hidden': 'true' }, rel === 'prev' ? '‹' : '›');
  const content = rel === 'prev' ? [arrow, label] : [label, arrow];
  return target
    ? el('a', { class: 'btn btn-small', href: deskHref(target), rel, 'aria-keyshortcuts': key, title: `${word} (${key})` }, ...content)
    : el('span', { class: 'btn btn-small is-disabled', 'aria-disabled': 'true' }, ...content);
}

function head(rec, list, index) {
  const creator = (rec.creator && rec.creator.name) || 'unknown';
  return el('header', { class: 'desk-head' },
    el('nav', { class: 'desk-top', 'aria-label': 'Queue' },
      el('a', { class: 'crumb', href: '#submissions' }, '← Queue'),
      el('p', { class: 'desk-pos' }, index >= 0 ? `${index + 1} of ${list.length}` : `${plural(list.length, 'game')} waiting`),
      el('div', { class: 'desk-step' }, stepLink(list[index - 1], 'Previous', 'K', 'prev'), stepLink(list[index + 1], 'Next', 'J', 'next'))),
    el('h1', { class: 'desk-title' }, rec.title || 'Untitled'),
    el('p', { class: 'desk-byline' }, 'by ', el('strong', {}, creator), ' · ', timeAgo(rec.receivedAt)));
}

/** Flags on top in plain words; each one jumps to (and lights up) the field it is about. No flags, no box. */
function callout(flags) {
  if (!flags.length) return null;
  const items = flags.map((f) => {
    const jump = el('button', { type: 'button', class: 'callout-jump' },
      el('strong', {}, flagWord(f.type)), ` in the ${FIELD_WORDS[f.field] || f.field}`);
    jump.addEventListener('click', () => {
      const row = document.getElementById(fieldRowId(f.field));
      if (!row) return;
      row.scrollIntoView({ block: 'center', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
      row.classList.remove('is-pointed');
      void row.offsetWidth; // restart the highlight
      row.classList.add('is-pointed');
    });
    return el('li', {}, jump, el('span', { class: 'callout-note' }, f.note));
  });
  return el('section', { class: 'callout callout-warn', 'aria-labelledby': 'callout-h' },
    el('h2', { id: 'callout-h' }, el('span', { 'aria-hidden': 'true' }, '⚑ '), flags.length === 1 ? 'One thing to check' : `${flags.length} things to check`),
    el('ul', {}, ...items));
}

function sheet(id, title, ...body) {
  return el('section', { class: `sheet sheet-${id}`, 'aria-labelledby': `sheet-${id}-h` },
    el('h2', { class: 'box-h', id: `sheet-${id}-h` }, title), ...body);
}

function factSheet(rec, flags, slugField) {
  const byField = (field) => flags.filter((f) => f.field === field);
  const row = (label, value, field) => [label, value, field ? { flagged: flagMark(byField(field)), id: fieldRowId(field) } : {}];
  const text = (v) => (v ? el('span', { class: 'long-text' }, v) : null);
  const creator = rec.creator || {};
  const rom = rec.rom || {};
  const email = rec.contactEmail;
  const tags = rec.tags || [];
  return el('div', { class: 'desk-sheets' },
    sheet('public', 'What players see',
      el('div', { class: 'shelf-preview' },
        cartridge({ title: rec.title, creator: creator.name, cover: coverUrl(rec.id), verified: rec.verifiedOnChromatic === true },
          { cls: 'cart-preview', eager: true }),
        slugField ? slugField.node : el('p', { class: 'box-note' }, 'Publishing is off, so there is no URL name to choose (see Home).')),
      sheetList([
        row('Title', rec.title, 'title'),
        row('Description', text(rec.description), 'description'),
        row('Creator', creator.name, 'creatorName'),
        row('Creator’s website', creator.url ? outLink(creator.url) : null, 'creatorUrl'),
        row('Tags', tags.map(tagLabel).join(', ')),
        row('Source code', rec.sourceUrl ? outLink(rec.sourceUrl) : null, 'sourceUrl'),
        row('License', rec.license, 'license'),
        row('Concept', text(rec.concept), 'concept'),
        row('Played on a Chromatic', rec.verifiedOnChromatic ? 'Yes (shown as Verified)' : 'No'),
      ])),
    sheet('private', 'Only you see this',
      sheetList([
        row('Contact email', email ? el('a', { href: `mailto:${email}` }, email) : null),
        row('ID', el('code', {}, rec.id)),
      ])),
    sheet('rom', 'ROM',
      sheetList([
        row('Built-in title', rom.headerTitle ? el('code', {}, rom.headerTitle) : null, 'rom'),
        row('Size', formatSizeShort(rom.sizeBytes)),
        row('Colour', colourSupport(rom.cgb)),
        row('SHA-256', el('code', { class: 'hash-text' }, rom.sha256 || '')),
      ])),
    sheet('check', 'Before you approve', el('ul', { class: 'checklist' }, ...CHECKLIST.map((item) => el('li', {}, item)))));
}

function skeleton() {
  return el('div', { class: 'desk' },
    el('header', { class: 'desk-head' }, bar('14em'), bar('60%', 'bar-h1'), bar('40%'), el('p', { class: 'visually-hidden' }, 'Loading the game…')),
    el('div', { class: 'desk-grid' },
      el('div', { class: 'desk-player' }, el('div', { class: 'device desk-device is-blank' })),
      el('div', { class: 'desk-sheets' }, el('div', { class: 'sheet is-blank' }), el('div', { class: 'sheet is-blank' }))));
}

/** After a decision: the next waiting game (the one after this, else the oldest), or the empty queue. */
async function moveOn(fromIndex, message) {
  let list;
  try {
    list = await loadQueue();
  } catch {
    setStatus(message, 'ok');
    location.replace('#submissions');
    return;
  }
  const next = list[Math.min(fromIndex, list.length - 1)];
  setStatus([...message, ' ', el('strong', {}, list.length ? `${list.length} left.` : 'That was the last one.')], 'ok');
  location.replace(next ? deskHref(next) : '#submissions');
}

export async function showSubmission(id, session) {
  const live = startView(skeleton());
  let rec;
  let list;
  try {
    // One decided here a moment ago is gone, even while the server can still read it back.
    if (isGone('submissions', id)) throw new ApiFailure(404, 'not_found', 'Not in the queue.');
    [rec, list] = await Promise.all([request(`submissions/${encodeURIComponent(id)}`), loadQueue()]);
  } catch (err) {
    if (!live()) return;
    if (err.status === 404) {
      showView(el('h1', { class: 'visually-hidden' }, 'Not in the queue'), lcdState('Not found',
        'This game isn’t in the queue. It was published or rejected already, or the link is wrong.',
        el('a', { class: 'btn btn-primary', href: '#review' }, 'Start reviewing'), el('a', { class: 'btn', href: '#submissions' }, 'Open the queue')));
    } else if (err.status !== 401) {
      showView(el('h1', { class: 'visually-hidden' }, 'Review desk'), failureState(err, () => showSubmission(id, session)));
    }
    return;
  }
  if (!live()) return;
  const index = list.findIndex((s) => s.id === rec.id);
  const flags = Array.isArray(rec.flags) ? rec.flags : [];
  const player = handheld(rec);
  const slugField = session.publishing ? urlNameField(rec) : null;
  // Where the next game will be once this one leaves the list: the same position.
  const decisions = decisionBar(rec, session, slugField, (message) => moveOn(Math.max(index, 0), message));
  const go = (target) => () => { if (target) location.hash = deskHref(target); };
  setViewKeys({
    j: go(list[index + 1]),
    k: go(list[index - 1]),
    p: player.focus,
    u: () => { if (slugField) slugField.focus(); },
    a: decisions.approve,
    r: decisions.reject,
    b: decisions.ban,
  });
  showView(el('div', { class: 'desk' },
    head(rec, list, index),
    el('div', { class: `desk-grid${flags.length ? ' has-flags' : ''}` },
      callout(flags),
      el('section', { class: 'desk-play', 'aria-label': 'Play it' }, player.node),
      factSheet(rec, flags, slugField)),
    decisions.node));
}
