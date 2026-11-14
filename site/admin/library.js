// The live library as the public site serves it (../games.json): which URL names are taken, and
// the title and cover of a reported or banned game. It is the deployed copy, so it can lag a
// publish by a minute or two; the server re-checks slugs when publishing.
import { SLUG_RE } from '../assets/js/contract.js';

const SHA256_RE = /^[0-9a-f]{64}$/;
const COVER_RE = /^games\/[a-z0-9-]+\/cover\.png$/; // what add_game.py writes; anything else is ignored

let pending = null;

/** Resolves to { bySlug: Map, bySha: Map } of { slug, title, creator, cover }; empty maps if it can't load. */
export function loadLibrary() {
  if (!pending) {
    pending = fetch('../games.json', { cache: 'no-store' })
      .then((res) => (res.ok ? res.json() : Promise.reject(new Error(`games.json: HTTP ${res.status}`))))
      .then((data) => {
        const bySlug = new Map();
        const bySha = new Map();
        for (const g of Array.isArray(data && data.games) ? data.games : []) {
          if (!g || typeof g.slug !== 'string' || !SLUG_RE.test(g.slug)) continue;
          const game = {
            slug: g.slug,
            title: typeof g.title === 'string' ? g.title : g.slug,
            creator: g.creator && typeof g.creator.name === 'string' ? g.creator.name : '',
            cover: typeof g.cover === 'string' && COVER_RE.test(g.cover) ? `../${g.cover}` : null,
          };
          bySlug.set(game.slug, game);
          const sha = g.rom && typeof g.rom.sha256 === 'string' ? g.rom.sha256.toLowerCase() : '';
          if (SHA256_RE.test(sha)) bySha.set(sha, game);
        }
        return { bySlug, bySha };
      })
      .catch(() => {
        pending = null; // try again next time
        return { bySlug: new Map(), bySha: new Map() };
      });
  }
  return pending;
}

/** Forget the copy, after this page has added a game (the next look-up fetches it again). */
export function forgetLibrary() {
  pending = null;
}
