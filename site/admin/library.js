// The live library as the public site serves it (../games.json): which URL names are taken, and
// the title and cover of a reported or banned game. It is the deployed copy, so it can lag a
// publish or a removal by a minute or two; the server re-checks slugs when publishing, and games
// removed from this page are left out here for a while (below) so they don't seem to come back.
import { ASSET_VERSION_LENGTH, SLUG_RE } from '../assets/js/contract.js';
import { session as tabStorage } from '../assets/js/storage.js';

const SHA256_RE = /^[0-9a-f]{64}$/;
const COVER_RE = /^games\/[a-z0-9-]+\/cover\.png$/; // what add_game.py writes; anything else is ignored

// URL names removed from this page, with when, kept for this tab (sessionStorage, so a reload
// doesn't bring them back while the deploy catches up). After REMOVED_FOR_MS the deployed copy is
// trusted again: a game still listed by then really is still live.
const REMOVED_KEY = 'brew-retro-admin:removed';
const REMOVED_FOR_MS = 10 * 60 * 1000;
let removedHere = {}; // slug -> ms; the in-memory copy, used when storage is blocked

function removedNow(nowMs = Date.now()) {
  let stored = null;
  try { stored = JSON.parse(tabStorage.get(REMOVED_KEY) || 'null'); } catch { /* damaged: ignore it */ }
  const all = { ...(stored && typeof stored === 'object' ? stored : {}), ...removedHere };
  const fresh = {};
  for (const [slug, at] of Object.entries(all)) if (Number.isFinite(at) && nowMs - at < REMOVED_FOR_MS) fresh[slug] = at;
  return fresh;
}

/** Remembers that this page removed `slug`, so the lagging games.json doesn't show it again. */
export function markRemoved(slug) {
  removedHere = { ...removedNow(), [slug]: Date.now() };
  tabStorage.set(REMOVED_KEY, JSON.stringify(removedHere));
}

/** Forgets a removal again, once the same URL name has been published from this page. */
export function markPublished(slug) {
  const left = removedNow();
  delete left[slug];
  removedHere = left;
  tabStorage.set(REMOVED_KEY, JSON.stringify(left));
}

let pending = null;

/**
 * Resolves to { bySlug: Map, bySha: Map, ok } of { slug, title, creator, cover, verified, entry },
 * newest first as the catalog lists them; empty maps and ok: false if it can't load. `cover`
 * carries the ROM's version (`?v=`), as the public pages link it, so an update's new cover shows;
 * `entry` is the catalog entry itself, for the desk's comparison of an update (text only).
 */
export function loadLibrary() {
  if (!pending) {
    pending = fetch('../games.json', { cache: 'no-store' })
      .then((res) => (res.ok ? res.json() : Promise.reject(new Error(`games.json: HTTP ${res.status}`))))
      .then((data) => {
        const removed = removedNow();
        const bySlug = new Map();
        const bySha = new Map();
        for (const g of Array.isArray(data && data.games) ? data.games : []) {
          if (!g || typeof g.slug !== 'string' || !SLUG_RE.test(g.slug) || removed[g.slug]) continue;
          const sha = g.rom && typeof g.rom.sha256 === 'string' ? g.rom.sha256.toLowerCase() : '';
          const version = SHA256_RE.test(sha) ? `?v=${sha.slice(0, ASSET_VERSION_LENGTH)}` : '';
          const game = {
            slug: g.slug,
            title: typeof g.title === 'string' ? g.title : g.slug,
            creator: g.creator && typeof g.creator.name === 'string' ? g.creator.name : '',
            cover: typeof g.cover === 'string' && COVER_RE.test(g.cover) ? `../${g.cover}${version}` : null,
            verified: g.verifiedOnChromatic === true,
            entry: g,
          };
          bySlug.set(game.slug, game);
          if (SHA256_RE.test(sha)) bySha.set(sha, game);
        }
        return { bySlug, bySha, ok: true };
      })
      .catch(() => {
        pending = null; // try again next time
        return { bySlug: new Map(), bySha: new Map(), ok: false };
      });
  }
  return pending;
}

/** Forget the copy, after this page has added or removed a game (the next look-up fetches it again). */
export function forgetLibrary() {
  pending = null;
}
