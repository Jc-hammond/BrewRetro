// The game catalog (games.json): fetched once per page and normalised so the pages can trust
// every field. Missing optional fields get safe defaults and unknown fields are ignored. Also the
// site's URLs for games, the player and the filtered library.
import { ASSET_VERSION_LENGTH, FIELD_LIMITS, MAX_SLUG_LENGTH, DATE_RE, SLUG_RE, TAGS } from './contract.js';

const SHA256_RE = /^[0-9a-f]{64}$/;

const str = (v) => (typeof v === 'string' ? v.trim() : '');

/** The URL as a string if it is an absolute http(s) URL, else null. */
function safeHttpUrl(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  try {
    const u = new URL(value.trim());
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.href : null;
  } catch {
    return null;
  }
}

/** Only plain relative paths inside the site: no scheme, no leading slash, no "..". */
function safeRelPath(value) {
  if (typeof value !== 'string') return null;
  const p = value.trim();
  if (!p || p.startsWith('/') || p.includes('\\') || /^[a-z][a-z0-9+.-]*:/i.test(p)) return null;
  if (p.split('/').includes('..')) return null;
  return p;
}

/**
 * A ROM or cover address with the build's version in it: the files are cached for a day, and an
 * update replaces them under the same names, so the ROM's hash makes a new build a new address.
 */
export function versioned(path, sha256) {
  return path && SHA256_RE.test(sha256) ? `${path}?v=${sha256.slice(0, ASSET_VERSION_LENGTH)}` : path;
}

function normaliseGame(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const slug = str(raw.slug);
  const title = str(raw.title);
  const rom = raw.rom && typeof raw.rom === 'object' ? raw.rom : {};
  const romPath = safeRelPath(rom.path);
  if (!SLUG_RE.test(slug) || slug.length > MAX_SLUG_LENGTH || !title || !romPath) return null;

  const creator = raw.creator && typeof raw.creator === 'object' ? raw.creator : {};
  const tags = Array.isArray(raw.tags)
    ? [...new Set(raw.tags.map(str).filter((t) => TAGS.includes(t)))]
    : [];
  const sha = str(rom.sha256).toLowerCase();
  const size = Number.isFinite(rom.sizeBytes) && rom.sizeBytes > 0 ? Math.floor(rom.sizeBytes) : null;
  const addedAt = DATE_RE.test(str(raw.addedAt)) ? str(raw.addedAt) : '';
  const updatedAt = DATE_RE.test(str(raw.updatedAt)) ? str(raw.updatedAt) : '';
  const romSha = SHA256_RE.test(sha) ? sha : '';

  return {
    slug,
    title,
    description: str(raw.description),
    // "How to play": one line, shown under the player; '' when the game has none.
    controls: str(raw.controls).replace(/\s+/g, ' ').slice(0, FIELD_LIMITS.controls),
    creator: { name: str(creator.name) || 'Unknown creator', url: safeHttpUrl(creator.url) },
    tags,
    addedAt,
    updatedAt: updatedAt && updatedAt >= addedAt ? updatedAt : '',
    rom: {
      path: romPath,
      url: versioned(romPath, romSha), // what pages link and fetch; `path` is the file itself
      sizeBytes: size,
      sha256: romSha,
      cgb: rom.cgb === 'only' || rom.cgb === 'enhanced' ? rom.cgb : '',
    },
    cover: versioned(safeRelPath(raw.cover), romSha),
    sourceUrl: safeHttpUrl(raw.sourceUrl),
    license: str(raw.license).slice(0, FIELD_LIMITS.license),
    verifiedOnChromatic: raw.verifiedOnChromatic === true,
    concept: str(raw.concept),
  };
}

let cached = null;

/** Resolves to the normalised games, without duplicate slugs. A failed load can be retried. */
export function loadCatalog() {
  if (!cached) {
    // The pages <link rel="preload"> games.json, so this fetch reuses that response.
    cached = fetch('games.json')
      .then((res) => {
        if (!res.ok) throw new Error(`games.json: HTTP ${res.status}`);
        return res.json();
      })
      .then((data) => {
        const list = data && Array.isArray(data.games) ? data.games : null;
        if (!list) throw new Error('games.json: no "games" array');
        const seen = new Set();
        const games = [];
        for (const raw of list) {
          const game = normaliseGame(raw);
          if (game && !seen.has(game.slug)) {
            seen.add(game.slug);
            games.push(game);
          }
        }
        return games;
      })
      .catch((err) => {
        cached = null;
        throw err;
      });
  }
  return cached;
}

export function findGame(games, slug) {
  return games.find((g) => g.slug === slug) || null;
}

/* Site URLs, relative to the site root so the site works from any sub-path. */

/** Absolute URL for a site-relative path, resolved against the current page. */
export function absUrl(relative) {
  return new URL(relative, location.href).href;
}

export function gamePageHref(slug) {
  return `game.html?g=${encodeURIComponent(slug)}`;
}

export function playerHref(slug) {
  return `play/index.html?g=${encodeURIComponent(slug)}`;
}

/** index.html with the given filters in its query string (empty values left out). */
export function libraryHref(params = {}) {
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v) sp.set(k, v);
  const qs = sp.toString();
  return qs ? `index.html?${qs}` : 'index.html';
}
