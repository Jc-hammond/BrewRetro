// The queue: every waiting game as a cartridge on a shelf, oldest first, with when it was sent,
// how many flags it has (nothing when none) and an Update mark for a new version of a live game;
// the rest is on the desk. A card opens the review desk; so does "#review",
// which goes straight to the oldest.
import { el } from '../assets/js/dom.js';
import { coverUrl, request } from './api.js';
import { blankCartridge, cartridge } from './cartridge.js';
import { flagCount } from './flags.js';
import { withoutGone } from './gone.js';
import { setCounts } from './nav.js';
import { bar, failureState, lcdState, showView, startView, timeAgo } from './ui.js';

const SKELETON_CARDS = 4;

/** The pending summaries, oldest first; also keeps the header's count right. */
export async function loadQueue() {
  // Without the ones just published or rejected here, which the server may still list for a moment.
  const submissions = withoutGone('submissions', (await request('submissions')).submissions);
  setCounts({ pending: submissions.length });
  return submissions;
}

function card(s, i) {
  const href = `#submission/${encodeURIComponent(s.id)}`;
  return el('li', { class: 'shelf-item' },
    cartridge({ title: s.title, creator: s.creatorName, cover: coverUrl(s.id) }, { tag: 'a', href, eager: i < 4 }),
    el('p', { class: 'shelf-meta' },
      el('span', { class: 'shelf-facts' }, timeAgo(s.receivedAt, 'Sent')),
      s.updates ? el('span', { class: 'update-chip', title: `A new version of ${s.updates}` }, 'Update') : null,
      flagCount(s.flags)));
}

function head(text, action) {
  return el('header', { class: 'view-head' }, el('div', {}, el('h1', {}, 'Queue'), text ? el('p', { class: 'lede' }, text) : null), action);
}

export async function showQueue() {
  const live = startView(head('Loading…', null),
    el('ul', { class: 'shelf', 'aria-hidden': 'true' }, ...Array.from({ length: SKELETON_CARDS }, () =>
      el('li', { class: 'shelf-item' }, blankCartridge(), el('p', { class: 'shelf-meta' }, bar('10em'))))));
  let list;
  try {
    list = await loadQueue();
  } catch (err) {
    if (live() && err.status !== 401) showView(head('', null), failureState(err, showQueue));
    return;
  }
  if (!live()) return;
  if (!list.length) {
    showView(head('', null), lcdState('All clear', 'New games show up here as soon as they are sent.'));
    return;
  }
  // The count is on the tab and the flags on each card, so the line only says the order.
  showView(
    head('Oldest first.', el('a', { class: 'btn btn-primary btn-go', href: '#review' }, 'Start reviewing', el('span', { 'aria-hidden': 'true' }, '→'))),
    el('ul', { class: 'shelf' }, ...list.map(card)));
}

/** "#review": open the oldest waiting game on the desk, or say the queue is empty. */
export async function showOldest() {
  const live = startView(head('Loading…', null));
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
