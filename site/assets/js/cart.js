// A game in the library, drawn as a cartridge: cover as label art, and the title, creator and a
// line of tags and counters under it. The plastic takes its colour from the cover (cart-tint.js). index.html holds blank copies of the same markup while it loads.
import { tintCart } from './cart-tint.js';
import { gamePageHref } from './catalog.js';
import { el, icon, ICONS, verifiedBadge } from './dom.js';
import { cartCode, formatCount, tagLabel } from './format.js';

/**
 * `eager` cards (the first row) load their cover at high priority, the rest lazily.
 * Returns the list item and the counter box that fillCartStats fills in later.
 */
export function buildCart(game, eager) {
  const cover = el('img', {
    class: 'cover',
    src: game.cover || null,
    alt: '',
    width: '160',
    height: '144',
    decoding: 'async',
    loading: eager ? 'eager' : 'lazy',
    fetchpriority: eager ? 'high' : null,
  });
  const statsBox = el('span', { class: 'stats' });
  const link = el('a', { class: 'cart', href: gamePageHref(game.slug) },
    el('div', { class: 'cart-shell' },
      el('div', { class: 'cart-label', 'data-code': cartCode(game.slug) },
        el('div', { class: 'cart-art' }, cover))),
    el('h2', { class: 'cart-title' }, game.title),
    el('div', { class: 'cart-foot' },
      el('p', { class: 'cart-by' }, `by ${game.creator.name}`),
      game.verifiedOnChromatic ? verifiedBadge('cart-flag', 'Verified') : null),
    el('div', { class: 'cart-meta' },
      el('span', { class: 'cart-tags' }, game.tags.map(tagLabel).join(' · ')),
      statsBox));
  if (game.cover) tintCart(link, cover, game.slug);
  return { li: el('li', {}, link), statsBox };
}

function counter(paths, n, noun) {
  return el('span', { class: 'stat' }, icon(paths, { fill: true }),
    formatCount(n), el('span', { class: 'visually-hidden' }, ` ${noun}`));
}

/** Plays and likes, each left out while it is zero. */
export function fillCartStats(box, stats) {
  const parts = [];
  if (stats.plays > 0) parts.push(counter(ICONS.play, stats.plays, stats.plays === 1 ? 'play' : 'plays'));
  if (stats.likes > 0) parts.push(counter(ICONS.heart, stats.likes, stats.likes === 1 ? 'like' : 'likes'));
  box.replaceChildren(...parts);
}
