/*
 * Play counting (SPEC-V2.md "Player", "Stats API"): one POST when a catalog
 * game starts, with the shared anonymous voter id. Best effort: any failure
 * is ignored, and local mode never counts.
 */
import { localMode, slug, PLAYS_URL, VOTER_KEY, VOTER_RE, VOTER_BYTES } from './config.js';
import { readStored, writeStored } from './storage.js';

let memoryVoter = '';   // used for the page's lifetime when storage is unavailable

/** The shared voter id, created on first need exactly as the site creates it. */
function voterId() {
  const stored = readStored(VOTER_KEY);
  if (stored && VOTER_RE.test(stored)) return stored;
  if (memoryVoter) return memoryVoter;
  const bytes = new Uint8Array(VOTER_BYTES);
  crypto.getRandomValues(bytes);
  let id = '';
  for (const b of bytes) id += (b < 16 ? '0' : '') + b.toString(16);
  memoryVoter = id;
  writeStored(VOTER_KEY, id);
  return id;
}

export function countPlay() {
  if (localMode) return;
  try {
    fetch(PLAYS_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ slug, voter: voterId() }),
      keepalive: true,
    }).catch(() => {});
  } catch (_) { /* fetch unavailable or the voter id failed: the play is simply not counted */ }
}
