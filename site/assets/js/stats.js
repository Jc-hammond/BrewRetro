// Play counts and likes: one GET api/stats per page view, shared by whoever asks, and the
// visitor's own likes and voter id. Every failure is quiet: callers get null and show no numbers.
import { LIKES_KEY, SLUG_RE, VOTER_BYTES, VOTER_KEY, VOTER_RE } from './contract.js';
import { importDevModule } from './devhooks.js';
import { toCount } from './format.js';
import { local } from './storage.js';

// On localhost, ?stub=stats|stats-slow|stats-likefail|stats-fail swaps in a fake API.
let apiFetch = (url, init) => fetch(url, init);
const stubMode = new URLSearchParams(location.search).get('stub') || '';
const ready = stubMode.startsWith('stats')
  ? importDevModule('stats-stub.js').then((m) => { if (m) apiFetch = m.makeStatsFetch(stubMode); })
  : Promise.resolve();

export const ZERO = Object.freeze({ plays: 0, plays7d: 0, likes: 0 });

let statsPromise = null;

/** Resolves to Map<slug, {plays, plays7d, likes}>, or null when stats are unavailable. */
export function loadStats() {
  if (!statsPromise) {
    statsPromise = ready
      .then(() => apiFetch('api/stats', { headers: { Accept: 'application/json' } }))
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        const games = data && data.games && typeof data.games === 'object' ? data.games : null;
        if (!games) return null;
        const map = new Map();
        for (const [slug, s] of Object.entries(games)) {
          if (!SLUG_RE.test(slug) || !s || typeof s !== 'object') continue;
          map.set(slug, { plays: toCount(s.plays), plays7d: toCount(s.plays7d), likes: toCount(s.likes) });
        }
        return map;
      })
      .catch(() => null);
  }
  return statsPromise;
}

/* Voter id and liked slugs. When storage is unavailable both live in memory for this page. */

let memoryVoter = null;

function newVoterId() {
  const bytes = new Uint8Array(VOTER_BYTES);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

/** The stored voter id, created on first need. */
function voterId() {
  const stored = local.get(VOTER_KEY);
  if (stored !== undefined) {
    if (stored && VOTER_RE.test(stored)) return stored;
    const id = newVoterId();
    if (local.set(VOTER_KEY, id)) return id;
  }
  if (!memoryVoter) memoryVoter = newVoterId();
  return memoryVoter;
}

let memoryLikes = null;
const likesInMemory = () => new Set(memoryLikes || []);

/** The slugs this visitor has liked. */
export function readLikes() {
  const raw = local.get(LIKES_KEY);
  if (raw === undefined) return likesInMemory();
  let list;
  try {
    list = JSON.parse(raw || '[]');
  } catch {
    return likesInMemory();
  }
  return new Set(Array.isArray(list) ? list.filter((s) => typeof s === 'string' && SLUG_RE.test(s)) : []);
}

export function rememberLike(slug, liked) {
  const set = readLikes();
  if (liked) set.add(slug);
  else set.delete(slug);
  memoryLikes = [...set];
  local.set(LIKES_KEY, JSON.stringify(memoryLikes));
}

/** POST api/likes. Resolves to {liked, likes}; rejects on any failure. */
export async function sendLike(slug, liked) {
  await ready;
  const res = await apiFetch('api/likes', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ slug, voter: voterId(), liked }),
  });
  if (!res.ok) throw new Error(`likes: HTTP ${res.status}`);
  const data = await res.json();
  if (!data || typeof data.liked !== 'boolean') throw new Error('likes: bad response');
  return { liked: data.liked, likes: toCount(data.likes) };
}
