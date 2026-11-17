// The review desk: one waiting game at a time. The game itself in the handheld, beside a fact
// sheet grouped by who sees it; anything flagged called out on top and marked where it appears;
// a sticky decision bar. After a decision the desk moves on to the next waiting game by itself.
// A new version of a live game is marked as an update of it, with what changes against the live
// entry (covers side by side), its fixed address instead of the URL name, and Publish update.
import { el } from '../assets/js/dom.js';
import { colourSupport, formatSizeShort, tagLabel } from '../assets/js/format.js';
import { ApiFailure, coverUrl, request } from './api.js';
import { cartridge } from './cartridge.js';
import { decisionBar, fixedAddress, urlNameField } from './decide.js';
import { FIELD_WORDS, fieldRowId, flagMark, flagWord } from './flags.js';
import { isGone } from './gone.js';
import { setViewKeys } from './keys.js';
import { loadLibrary } from './library.js';
import { handheld } from './player.js';
import { loadQueue } from './queue.js';
import { publicGameUrl } from './slug.js';
import { bar, failureState, lcdState, outLink, plural, setStatus, sheetList, showView, startView, timeAgo } from './ui.js';

const CHECKLIST = [ // as review.py's REVIEW_CHECKLIST
  'Play it: it boots and is a real game.',
  'The cover is appropriate.',
  'The title, description and other text are fine.',
  'The links go where they say.',
  'It is the uploader’s own work (not someone else’s game, characters, music or art).',
];

const deskHref = (s) => `#submission/${encodeURIComponent(s.id)}`;

// Games the server said are gone when an update was published (the deployed games.json can still
// list them for a minute): their updates are offered as new games from then on.
const goneTargets = new Set();

/** "‹ Previous" / "Next ›": a link, or a disabled-looking span at either end of the queue. */
function stepLink(target, word, key, rel) {
  const label = el('span', { class: 'step-word' }, word); // only the arrow on phones; still read out
  const arrow = el('span', { 'aria-hidden': 'true' }, rel === 'prev' ? '‹' : '›');
  const content = rel === 'prev' ? [arrow, label] : [label, arrow];
  return target
    ? el('a', { class: 'btn btn-small', href: deskHref(target), rel, 'aria-keyshortcuts': key, title: `${word} (${key})` }, ...content)
    : el('span', { class: 'btn btn-small is-disabled', 'aria-disabled': 'true' }, ...content);
}

/** The line under the byline that says this is an update, and of which game; or that it is gone. */
function updateNote(update) {
  if (!update) return null;
  if (!update.live) {
    return el('p', { class: 'desk-update is-gone' }, el('span', { class: 'update-chip' }, 'Update'),
      el('span', {}, 'A new version of ', el('code', {}, update.slug), ', which is no longer in the library. Publishing it adds it as a new game.'));
  }
  const name = update.target ? update.target.title : update.slug;
  return el('p', { class: 'desk-update' }, el('span', { class: 'update-chip' }, 'Update'),
    el('span', {}, 'A new version of ', el('a', { href: publicGameUrl(update.slug), target: '_blank', rel: 'noopener' }, `“${name}”`),
      ', which is live.'));
}

function head(rec, list, index, update) {
  const creator = (rec.creator && rec.creator.name) || 'unknown';
  return el('header', { class: 'desk-head' },
    el('nav', { class: 'desk-top', 'aria-label': 'Queue' },
      el('a', { class: 'crumb', href: '#submissions' }, '← Queue'),
      el('p', { class: 'desk-pos' }, index >= 0 ? `${index + 1} of ${list.length}` : `${plural(list.length, 'game')} waiting`),
      el('div', { class: 'desk-step' }, stepLink(list[index - 1], 'Previous', 'K', 'prev'), stepLink(list[index + 1], 'Next', 'J', 'next'))),
    el('h1', { class: 'desk-title' }, rec.title || 'Untitled'),
    el('p', { class: 'desk-byline' }, 'by ', el('strong', {}, creator), ' · ', timeAgo(rec.receivedAt)),
    updateNote(update));
}

const words = (v) => (v === undefined || v === null || v === '' ? '' : String(v));
const yesNo = (v) => (v === true ? 'Yes' : 'No');
const romWords = (rom) => (rom && rom.sha256 ? `${formatSizeShort(rom.sizeBytes)} · ${String(rom.sha256).slice(0, 12)}…` : '');

/**
 * What an update changes: every public field that differs from the live entry, now and new, then
 * the ones that stay, then both covers side by side. `target` is the live game from the library.
 */
function changesSheet(rec, target) {
  if (!target) {
    return sheet('changes', 'What changes', el('p', { class: 'box-note' },
      'The live library didn’t load, so there is nothing to compare with. Publishing still checks that the game is there.'));
  }
  const old = target.entry || {};
  const oldCreator = old.creator || {};
  const creator = rec.creator || {};
  const tagWords = (tags) => (Array.isArray(tags) ? tags.map(tagLabel).join(', ') : '');
  const fields = [
    ['Title', old.title, rec.title],
    ['Description', old.description, rec.description],
    ['How to play', old.controls, rec.controls],
    ['Creator', oldCreator.name, creator.name],
    ['Creator’s website', oldCreator.url, creator.url],
    ['Tags', tagWords(old.tags), tagWords(rec.tags)],
    ['Source code', old.sourceUrl, rec.sourceUrl],
    ['License', old.license, rec.license],
    ['Concept', old.concept, rec.concept],
    ['Played on a Chromatic', yesNo(old.verifiedOnChromatic), yesNo(rec.verifiedOnChromatic)],
    ['ROM', romWords(old.rom), romWords(rec.rom)],
  ];
  const changed = fields.filter(([, a, b]) => words(a) !== words(b));
  const same = fields.filter(([, a, b]) => words(a) === words(b)).map(([label]) => label);
  const side = (cls, label, value) => el('div', { class: `change-${cls}` }, el('span', { class: 'change-tag' }, label),
    value === '' ? el('span', { class: 'none' }, 'none') : el('span', { class: 'long-text' }, value));
  const list = el('dl', { class: 'change-list' }, ...changed.map(([label, a, b]) => el('div', { class: 'change-row' },
    el('dt', {}, label), el('dd', {}, side('old', 'Now', words(a)), side('new', 'New', words(b))))));
  const cover = (src, label) => el('figure', { class: 'cover-side' },
    src ? el('img', { class: 'cover', src, alt: `${label} cover`, width: '160', height: '144', decoding: 'async' }) : el('span', { class: 'cart-screen' }, 'No cover'),
    el('figcaption', { class: 'label' }, label));
  return sheet('changes', 'What changes',
    changed.length ? list : el('p', { class: 'box-note' }, 'Only the ROM and cover; every detail stays the same.'),
    same.length && changed.length ? el('p', { class: 'box-note change-same' }, `Unchanged: ${same.join(', ')}.`) : null,
    el('div', { class: 'cover-pair' }, cover(target.cover, 'Now'), cover(coverUrl(rec.id), 'New')));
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

function factSheet(rec, flags, slugField, update) {
  const byField = (field) => flags.filter((f) => f.field === field);
  const row = (label, value, field) => [label, value, field ? { flagged: flagMark(byField(field)), id: fieldRowId(field) } : {}];
  const text = (v) => (v ? el('span', { class: 'long-text' }, v) : null);
  const creator = rec.creator || {};
  const rom = rec.rom || {};
  const email = rec.contactEmail;
  const tags = rec.tags || [];
  return el('div', { class: 'desk-sheets' },
    update && update.live ? changesSheet(rec, update.target) : null,
    sheet('public', 'What players see',
      el('div', { class: 'shelf-preview' },
        cartridge({ title: rec.title, creator: creator.name, cover: coverUrl(rec.id), verified: rec.verifiedOnChromatic === true },
          { cls: 'cart-preview', eager: true }),
        update && update.live ? fixedAddress(update.slug)
          : slugField ? slugField.node : el('p', { class: 'box-note' }, 'Publishing is off, so there is no URL name to choose (see Home).')),
      sheetList([
        row('Title', rec.title, 'title'),
        row('Description', text(rec.description), 'description'),
        row('How to play', text(rec.controls), 'controls'),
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
  let library;
  try {
    // One decided here a moment ago is gone, even while the server can still read it back.
    if (isGone('submissions', id)) throw new ApiFailure(404, 'not_found', 'Not in the queue.');
    // The library too, for an update (it never fails: ok is false when it can't load).
    [rec, list, library] = await Promise.all([request(`submissions/${encodeURIComponent(id)}`), loadQueue(), loadLibrary()]);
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
  // An update of a live game keeps its address; one whose game has gone is published as new.
  const target = rec.updates ? library.bySlug.get(rec.updates) || null : null;
  const update = typeof rec.updates === 'string'
    ? { slug: rec.updates, target, live: !goneTargets.has(rec.updates) && (Boolean(target) || !library.ok) }
    : null;
  const slugField = session.publishing && !(update && update.live) ? urlNameField(rec) : null;
  // Where the next game will be once this one leaves the list: the same position.
  const decisions = decisionBar(rec, session, slugField, (message) => moveOn(Math.max(index, 0), message), {
    update,
    onTargetGone: () => { goneTargets.add(rec.updates); showSubmission(id, session); },
  });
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
    head(rec, list, index, update),
    el('div', { class: `desk-grid${flags.length ? ' has-flags' : ''}` },
      callout(flags),
      el('section', { class: 'desk-play', 'aria-label': 'Play it' }, player.node),
      factSheet(rec, flags, slugField, update)),
    decisions.node));
}
