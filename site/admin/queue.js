// The queue: every waiting game as a cartridge on a shelf, oldest first, with how long it has
// waited and whether anything was flagged. A card opens the review desk; so does "#review",
// which goes straight to the oldest.
import { el } from '../assets/js/dom.js';
import { formatSizeShort } from '../assets/js/format.js';
import { coverUrl, request } from './api.js';
import { blankCartridge, cartridge } from './cartridge.js';
import { flagCount } from './flags.js';
import { setCounts } from './nav.js';
import { bar, failureState, lcdState, plural, showView, startView, timeAgo } from './ui.js';

const SKELETON_CARDS = 4;

/** The pending summaries, oldest first; also keeps the header's count right. */
export async function loadQueue() {
  const { submissions } = await request('submissions');
  setCounts({ pending: submissions.length });
  return submissions;
}

function card(s, i) {
  const href = `#submission/${encodeURIComponent(s.id)}`;
  return el('li', { class: 'shelf-item' },
    cartridge({ title: s.title, creator: s.creatorName, cover: coverUrl(s.id) }, { tag: 'a', href, eager: i < 4 }),
    el('div', { class: 'shelf-meta' },
      i === 0 ? el('span', { class: 'next-tag' }, 'Next up') : null,
      flagCount(s.flags),
      el('span', { class: 'shelf-facts' }, timeAgo(s.receivedAt, 'Waiting ', ''), ` · ${formatSizeShort(s.sizeBytes)}`)));
}

function head(text, action) {
  return el('header', { class: 'view-head' }, el('div', {}, el('h1', {}, 'Queue'), el('p', { class: 'lede' }, text)), action);
}

export async function showQueue() {
  const live = startView(head('Loading the queue…', null),
    el('ul', { class: 'shelf', 'aria-hidden': 'true' }, ...Array.from({ length: SKELETON_CARDS }, () =>
      el('li', { class: 'shelf-item' }, blankCartridge(), el('div', { class: 'shelf-meta' }, bar('7em'), bar('9em'))))));
  let list;
  try {
    list = await loadQueue();
  } catch (err) {
    if (live() && err.status !== 401) showView(head('', null), failureState(err, showQueue));
    return;
  }
  if (!live()) return;
  if (!list.length) {
    showView(head('Nothing waiting.', null), lcdState('All clear', 'The queue is empty',
      'New games appear here as soon as they are sent, oldest first.', el('a', { class: 'btn', href: '#home' }, 'Back to Home')));
    return;
  }
  const flagged = list.filter((s) => s.flags > 0).length;
  showView(
    head(`${plural(list.length, 'game')} waiting, oldest first${flagged ? `; ${flagged} with something to check` : ''}.`,
      el('a', { class: 'btn btn-primary btn-go', href: '#review' }, 'Review the oldest', el('span', { 'aria-hidden': 'true' }, '→'))),
    el('ul', { class: 'shelf' }, ...list.map(card)));
}

/** "#review": open the oldest waiting game on the desk, or say the queue is empty. */
export async function showOldest() {
  const live = startView(head('Finding the oldest game…', null));
  let list;
  try {
    list = await loadQueue();
  } catch (err) {
    if (live() && err.status !== 401) showView(head('', null), failureState(err, showOldest));
    return;
  }
  if (!live()) return;
  location.replace(list.length ? `#submission/${encodeURIComponent(list[0].id)}` : '#submissions');
}
