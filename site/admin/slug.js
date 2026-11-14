// The URL name (slug) on the review desk: the one Approve & publish makes from the title, what is
// wrong with a typed one, and the public address it gives. No DOM here, so the worker tests can
// check slugify against site/_worker.js and tools/add_game.py (tests/worker/publish.test.js).
import { MAX_SLUG_LENGTH, SLUG_RE } from '../assets/js/contract.js';

/** 'Star Hopper: Deluxe!' -> 'star-hopper-deluxe', as the worker's slugify and add_game.py's. */
export function slugify(title) {
  const trimDashes = (s) => s.replace(/^-+|-+$/g, '');
  let s = trimDashes(String(title).normalize('NFKD').replace(/[^\x00-\x7F]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-'));
  if (s.length > MAX_SLUG_LENGTH) {
    s = s.slice(0, MAX_SLUG_LENGTH);
    if (s.includes('-')) s = s.slice(0, s.lastIndexOf('-'));
    s = trimDashes(s);
  }
  return s;
}

/** Why a typed URL name would be refused, in words, or null when its shape is fine. */
export function slugProblem(slug) {
  if (!slug) return 'Enter a URL name.';
  if (slug.length > MAX_SLUG_LENGTH) return `At most ${MAX_SLUG_LENGTH} characters (this is ${slug.length}).`;
  if (/[A-Z]/.test(slug)) return 'Lowercase letters only.';
  if (!SLUG_RE.test(slug)) return 'Use lowercase letters, digits and single hyphens between them (no spaces or other marks).';
  return null;
}

/**
 * The public site this admin page belongs to: the admin host is `admin.` + the site's own host
 * (ADMIN_HOST, and the home-page redirect in index.html, rely on the same rule). Anywhere else,
 * such as serve.py on 127.0.0.1, the site is on this same origin.
 */
export function publicOrigin(loc = location) {
  return loc.hostname.startsWith('admin.') ? `${loc.protocol}//${loc.host.slice('admin.'.length)}` : loc.origin;
}

/** A game's public page, as the library links to it (catalog.js gamePageHref). */
export function publicGameUrl(slug, loc = location) {
  return `${publicOrigin(loc)}/game.html?g=${encodeURIComponent(slug)}`;
}
