// A game drawn as the library draws it (the site's .cart: cover as label art, title, creator), so
// the owner judges a submission exactly as visitors will meet it. The cover is pixel art at
// 160x144; CSS keeps it pixelated at every size.
import { tintCart } from '../assets/js/cart-tint.js';
import { el, verifiedBadge } from '../assets/js/dom.js';
import { cartCode } from '../assets/js/format.js';
import { slugify } from './slug.js';

/**
 * `game`: { title, creator, cover (URL or null), verified? }. `tag` is the outer element ('a' with
 * `href` for a link, 'div' for a preview).
 */
export function cartridge(game, { tag = 'div', href = null, cls = '', eager = false } = {}) {
  const cover = game.cover
    ? el('img', { class: 'cover', src: game.cover, alt: '', width: '160', height: '144', decoding: 'async', loading: eager ? 'eager' : 'lazy' })
    : el('span', { class: 'cart-screen' }, 'No cover');
  const cart = el(tag, { class: `cart ${cls}`.trim(), href },
    el('span', { class: 'cart-shell' },
      el('span', { class: 'cart-label', 'data-code': cartCode(game.slug || game.title) },
        el('span', { class: 'cart-art' }, cover))),
    // Long titles and names are cut to fit, as on the library; the tooltip has them whole.
    el('span', { class: 'cart-title', title: game.title || null }, game.title || 'Untitled'),
    el('span', { class: 'cart-foot' }, el('span', { class: 'cart-by', title: game.creator || null }, `by ${game.creator || 'unknown'}`),
      game.verified ? verifiedBadge('cart-flag', 'Verified') : null));
  // The plastic colour the library will give it: from the cover, or else from the URL name.
  if (game.cover) tintCart(cart, cover, game.slug || slugify(game.title || ''));
  return cart;
}

/** The same shape with nothing in it, for skeletons. */
export function blankCartridge() {
  return el('span', { class: 'cart is-blank', 'aria-hidden': 'true' },
    el('span', { class: 'cart-shell' },
      el('span', { class: 'cart-label' },
        el('span', { class: 'cart-art' }))),
    el('span', { class: 'cart-title' }, 'Loading'),
    el('span', { class: 'cart-foot' }, el('span', { class: 'cart-by' }, 'by …')));
}
