// The cartridge on upload.html: the same object the library draws (cart.js), filled in live.
// Each step does one thing to it: the ROM goes in, Print puts a frame on the label, typing
// writes the label, and sending stamps it. It is a preview only (aria-hidden in the page): the
// steps themselves carry everything it shows.
import { clearTint, tintCart } from './cart-tint.js';
import { cartCode, tagLabel } from './format.js';

const $ = (id) => document.getElementById(id);
const cart = $('cart');
const label = $('cart-label');
const coverImage = $('cart-cover');
const screenText = $('cart-screen');
const titleText = $('cart-title');
const byText = $('cart-by');
const tagsText = $('cart-tags');
const flag = $('cart-flag');
const stamp = $('cart-stamp');

// The plastic takes its colour from the printed frame, as it will in the library.
tintCart(cart, coverImage, '');

const SCREEN_TEXT = { empty: 'Insert game', inserted: 'Press Print' };

/** Restart a one-shot animation class. Under reduced motion the CSS defines none, so it is inert. */
function replay(node, cls) {
  node.classList.remove(cls);
  void node.offsetWidth; // a reflow, so removing and re-adding the class restarts the animation
  node.classList.add(cls);
}
for (const node of [cart, coverImage, titleText]) {
  node.addEventListener('animationend', (e) => {
    if (e.target === node) node.className = node.className.replace(/\s*\bis-anim-\S+/g, '');
  });
}

function setState(state) {
  cart.dataset.state = state;
  screenText.textContent = SCREEN_TEXT[state] || '';
  coverImage.hidden = state !== 'printed';
}

/** What the label says. Empty values show the placeholder the library would never show. */
export function setCartLabel({ title, by, tags, verified }) {
  label.dataset.code = cartCode(title);
  titleText.textContent = title || 'Your game';
  titleText.classList.toggle('is-placeholder', !title);
  byText.textContent = `by ${by || 'you'}`;
  tagsText.textContent = tags.map(tagLabel).join(' · ');
  flag.hidden = !verified;
}

/** A ROM went in: the cart drops into place and the title is printed on. */
export function insertCart() {
  if (cart.dataset.state === 'empty') setState('inserted');
  replay(cart, 'is-anim-insert');
  replay(titleText, 'is-anim-type');
}

/** A frame was printed onto the label. */
export function printCart(url) {
  coverImage.src = url;
  setState('printed');
  replay(coverImage, 'is-anim-print');
}

/** The ROM was replaced: the old label art no longer belongs to it. */
export function clearCartCover() {
  coverImage.removeAttribute('src');
  clearTint(cart);
  if (cart.dataset.state === 'printed') setState('inserted');
}

export function emptyCart() {
  coverImage.removeAttribute('src');
  clearTint(cart);
  setState('empty');
  stampCart(false);
}

/** "In review", pressed onto the label when the submission is accepted. */
export function stampCart(on) {
  stamp.hidden = !on;
  if (on) replay(stamp, 'is-anim-stamp');
}
