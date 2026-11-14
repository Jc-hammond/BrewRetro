// Small DOM builders shared by the pages. Text always goes in as text nodes, never as HTML.

/**
 * el('p', { class: 'x' }, 'text', child). Attributes that are null, undefined or false are
 * skipped; true sets an empty (boolean) attribute.
 */
export function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [name, value] of Object.entries(attrs)) {
    if (value === null || value === undefined || value === false) continue;
    if (name === 'class') node.className = value;
    else node.setAttribute(name, value === true ? '' : value);
  }
  for (const child of children) {
    if (child === null || child === undefined || child === false) continue;
    node.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return node;
}

const SVG_NS = 'http://www.w3.org/2000/svg';

/** A decorative 24x24 icon drawn from path strings: stroked by default, filled with `fill`. */
export function icon(paths, { fill = false } = {}) {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  svg.setAttribute('fill', fill ? 'currentColor' : 'none');
  if (!fill) {
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '2');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
  }
  for (const d of paths) {
    const path = document.createElementNS(SVG_NS, 'path');
    path.setAttribute('d', d);
    svg.append(path);
  }
  return svg;
}

/** Icons used on more than one page. */
export const ICONS = {
  verified: ['M20 6 9 17l-5-5'],
  play: ['M7 4.5v15l12-7.5z'],
  heart: ['M12 20.5 4.6 13.3a4.6 4.6 0 0 1 6.5-6.6l.9.9.9-.9a4.6 4.6 0 0 1 6.5 6.6z'],
};

/** The "Verified on Chromatic" badge: a full one on the game page, a short flag on cards. */
export function verifiedBadge(cls = 'badge', label = 'Verified on Chromatic') {
  return el('span', { class: cls }, icon(ICONS.verified), label);
}

const COUNTER_SHOW_AT = 0.8; // character counters appear at 80% of the limit…
const COUNTER_NEAR_LIMIT = 0.95; // …and turn to the accent at 95%

/** A form field's character counter: empty (hidden by CSS) until the text nears `limit`. */
export function showCount(counter, length, limit) {
  counter.textContent = length >= limit * COUNTER_SHOW_AT ? `${length} / ${limit}` : '';
  counter.classList.toggle('is-near', length >= limit * COUNTER_NEAR_LIMIT);
}

/**
 * Scroll `node` wholly onto the screen if any of it is off: to the top when it is taller than
 * the screen, otherwise by the least that shows it. Used when a game starts, so a handheld that
 * was drawn part-way down a short screen is all there to play on.
 */
export function bringIntoView(node) {
  const box = node.getBoundingClientRect();
  // What a sticky bar covers (the page's scroll-padding-bottom) is not on screen either.
  const visible = window.innerHeight - (parseFloat(getComputedStyle(document.documentElement).scrollPaddingBottom) || 0);
  if (box.top >= 0 && box.bottom <= visible) return;
  node.scrollIntoView({
    block: box.height >= visible ? 'start' : 'nearest',
    behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth',
  });
}
