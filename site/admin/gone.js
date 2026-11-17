// What this page has just deleted (a rejected or published submission, a dismissed report, done
// feedback, a lifted ban). The server's lists can keep showing a deleted item for up to a minute
// (Cloudflare KV catches up in its own time), so without this a game just rejected is still in the
// queue, still counted, and is the one the desk opens next. Each id is remembered for this tab
// (sessionStorage, so a reload doesn't bring it back) and left out of every list and count until
// GONE_FOR_MS has passed; after that the server is trusted again.
import { session as tabStorage } from '../assets/js/storage.js';
import { request } from './api.js';

const GONE_KEY = 'brew-retro-admin:gone';
const GONE_FOR_MS = 2 * 60 * 1000;
let goneHere = {}; // "kind:id" -> ms; the in-memory copy, used when storage is blocked

function goneNow(nowMs = Date.now()) {
  let stored = null;
  try { stored = JSON.parse(tabStorage.get(GONE_KEY) || 'null'); } catch { /* damaged: ignore it */ }
  const all = { ...(stored && typeof stored === 'object' ? stored : {}), ...goneHere };
  const fresh = {};
  for (const [key, at] of Object.entries(all)) if (Number.isFinite(at) && nowMs - at >= 0 && nowMs - at < GONE_FOR_MS) fresh[key] = at;
  return fresh;
}

/** Remembers that this page deleted `id` from `kind`: 'submissions', 'reports', 'feedback' or 'bans'. */
export function markGone(kind, id) {
  goneHere = { ...goneNow(), [`${kind}:${id}`]: Date.now() };
  tabStorage.set(GONE_KEY, JSON.stringify(goneHere));
}

export function isGone(kind, id) {
  return Object.prototype.hasOwnProperty.call(goneNow(), `${kind}:${id}`);
}

/** `items` without the ones this page deleted; `key` is the field that holds the id. */
export function withoutGone(kind, items, key = 'id') {
  const gone = goneNow();
  return items.filter((item) => !Object.prototype.hasOwnProperty.call(gone, `${kind}:${item[key]}`));
}

// kind (also its path under api/admin/ and the list's name in the answer) -> [overview field, id field]
const OVERVIEW = { submissions: ['pending', 'id'], reports: ['reports', 'id'], feedback: ['feedback', 'id'], bans: ['bans', 'sha256'] };

/**
 * GET api/admin/overview with its counts made right. The overview only has numbers, so for a kind
 * this page deleted from a moment ago the list itself is fetched and counted without those.
 */
export async function loadOverview() {
  const o = await request('overview');
  const recent = Object.keys(goneNow());
  await Promise.all(Object.entries(OVERVIEW).map(async ([kind, [field, key]]) => {
    if (!recent.some((k) => k.startsWith(`${kind}:`))) return;
    try {
      const items = withoutGone(kind, (await request(kind))[kind], key);
      o[field] = items.length;
      if (kind === 'submissions') o.oldestPendingAt = items.length ? items[0].receivedAt : null;
    } catch { /* the server's own number will do */ }
  }));
  return o;
}
