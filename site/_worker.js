/*
 * Brew Retro: the whole backend, as a Cloudflare Pages advanced-mode worker.
 *
 * Plain ES module, no imports, no build step. It must sit at the root of the deployed folder
 * (site/_worker.js -> /_worker.js in the zip). Everything outside /api/ is the static site,
 * served by env.ASSETS; tools/localapi.py mirrors these routes for local development.
 *
 * Bindings on the Pages project:
 *   SUBMISSIONS          KV namespace: the pending queue, ROM bans and reports. Missing -> 503 storage_unavailable.
 *   DB                   D1 database: play counts and likes (tables create themselves).
 *                        Missing -> the stats routes answer 503 stats_unavailable.
 *   ADMIN_TOKEN          secret, at least 16 characters. Missing/short -> 503 admin_disabled.
 *   DISCORD_WEBHOOK_URL  optional secret; each new submission and report is announced there.
 *
 * Routes (all JSON, Cache-Control: no-store unless noted; errors are
 * { "error": { "code", "message", "field" } }):
 *   POST   /api/submissions                    multipart rom + cover + meta (+ honeypot website) -> 201 { id }
 *   POST   /api/reports                        { slug, reason, details?, contactEmail?, website } -> 201 { id }
 *   GET    /api/admin/submissions              admin: { submissions: [summary] }, oldest first
 *   GET    /api/admin/submissions/<id>         admin: the stored record
 *   GET    /api/admin/submissions/<id>/rom     admin: ROM bytes
 *   GET    /api/admin/submissions/<id>/cover   admin: cover PNG bytes
 *   DELETE /api/admin/submissions/<id>         admin: { deleted: true }
 *   GET    /api/admin/bans                     admin: { bans: [{ sha256, at, reason }] }
 *   POST   /api/admin/bans                     admin: { sha256, reason? } -> { banned: true }
 *   DELETE /api/admin/bans/<sha256>            admin: { deleted: true }
 *   GET    /api/admin/reports                  admin: { reports: [{ id, slug, reason, receivedAt }] }, oldest first
 *   GET    /api/admin/reports/<id>             admin: the stored report (includes the private contact email)
 *   DELETE /api/admin/reports/<id>             admin: { deleted: true }
 *   GET    /api/stats                          { games: { <slug>: { plays, plays7d, likes } }, generatedAt },
 *                                              Cache-Control: public, max-age=60
 *   POST   /api/plays                          { slug, voter } -> { counted }
 *   POST   /api/likes                          { slug, voter, liked } -> { liked, likes }
 *   anything else under /api/                  404 not_found; a wrong method is 405 method_not_allowed
 *   everything outside /api/                   env.ASSETS; /vendor/ and /games/ get a one-day Cache-Control
 *
 * A few pure helpers are exported by name for the browser tests in tests/worker/.
 */

// ---------------------------------------------------------------------------------------------
// Limits and patterns. The upload rules must match tools/rules.py, tools/submission.py and
// site/assets/js/romcheck.js + upload.js; the tag list and slug rule also site/assets/js/catalog.js.
// ---------------------------------------------------------------------------------------------

const MAX_BODY_BYTES = 3 * 1024 * 1024; // 3 MiB
const ROM_MIN_BYTES = 32768;
const ROM_MAX_BYTES = 2097152;
const COVER_MAX_BYTES = 200 * 1024; // "200 KB"
const COVER_WIDTH = 160;
const COVER_HEIGHT = 144;
const RATE_LIMIT_PER_DAY = 5;
const RATE_LIMIT_TTL_SECONDS = 2 * 24 * 60 * 60;
const QUEUE_MAX = 100;
// How old a sha: index entry with no submission behind it must be before it is treated as left
// over from a failed store (well past KV's propagation delay).
const ORPHAN_INDEX_MIN_AGE_MS = 10 * 60 * 1000;
const ADMIN_TOKEN_MIN_LENGTH = 16;
const ID_PATTERN = /^[a-z0-9]{6,12}-[0-9a-f]{8}$/;
const TAGS = Object.freeze([
  'action', 'adventure', 'arcade', 'platformer', 'puzzle', 'racing', 'rpg',
  'shooter', 'sports', 'strategy', 'other',
]);

const STATS_BODY_MAX = 1024;
export const PLAYS_PER_DAY = 300;
export const LIKE_CHANGES_PER_DAY = 60;
const STATS_MAX_AGE = 60;
const SLUG_CACHE_MS = 60 * 1000;
const PRUNE_EVERY_MS = 60 * 60 * 1000;
const PRUNE_AFTER_DAYS = 2;
const SLUG_PATTERN = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const SLUG_MAX = 48;
const VOTER_PATTERN = /^[0-9a-f]{32}$/;

// Moderation and reports. Must match tools/rules.py; the word lists themselves exist only in the
// MODERATION block further down.
const LOOKALIKES = new Map(Object.entries({ 0: 'o', 1: 'i', 3: 'e', 4: 'a', 5: 's', 7: 't', '@': 'a', $: 's', '!': 'i' }));
const MATCH_SUFFIXES = Object.freeze(['s', 'es', 'ed', 'er', 'ers', 'ing']);
const LINK_SHORTENERS = new Set([
  'bit.ly', 'bitly.com', 'tinyurl.com', 't.co', 'goo.gl', 'ow.ly', 'is.gd', 'v.gd', 'buff.ly',
  'rebrand.ly', 'cutt.ly', 'shorturl.at', 'tiny.cc', 'rb.gy', 't.ly', 's.id', 'lnkd.in', 'adf.ly',
  'shorte.st',
]);
const BAN_REASON_MAX = 200;
const BAN_BODY_MAX = 1024;
const SHA256_PATTERN = /^[0-9a-f]{64}$/;
const REPORT_BODY_MAX = 2048;
const REPORT_REASONS = Object.freeze(['broken', 'not_original', 'offensive', 'other']);
const REPORT_DETAILS_MIN = 10;
const REPORT_DETAILS_MAX = 500;
const REPORTS_PER_DAY = 5;
const REPORTS_OPEN_MAX = 200;

const ASSET_CACHE_CONTROL = 'public, max-age=86400';
const CACHEABLE_ASSET_STATUS = new Set([200, 206, 304]);

const DAY_MS = 24 * 60 * 60 * 1000;

// Also in tools/gbrom.py and site/assets/js/romcheck.js.
export const NINTENDO_LOGO = new Uint8Array([
  0xCE, 0xED, 0x66, 0x66, 0xCC, 0x0D, 0x00, 0x0B, 0x03, 0x73, 0x00, 0x83, 0x00, 0x0C, 0x00, 0x0D,
  0x00, 0x08, 0x11, 0x1F, 0x88, 0x89, 0x00, 0x0E, 0xDC, 0xCC, 0x6E, 0xE6, 0xDD, 0xDD, 0xD9, 0x99,
  0xBB, 0xBB, 0x67, 0x63, 0x6E, 0x0E, 0xEC, 0xCC, 0xDD, 0xDC, 0x99, 0x9F, 0xBB, 0xB9, 0x33, 0x3E,
]);

const PNG_SIGNATURE = [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A];

// ---------------------------------------------------------------------------------------------
// SQL for the stats routes. tools/statsdb.py reads this block out of this file and runs the same
// statements on sqlite3, so keep its shape: one single-quoted statement per line, ?N parameters.
// ---------------------------------------------------------------------------------------------

/* SQL:BEGIN */
export const SQL_SCHEMA = Object.freeze([
  'CREATE TABLE IF NOT EXISTS play_days (slug TEXT NOT NULL, day TEXT NOT NULL, count INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (slug, day))',
  'CREATE TABLE IF NOT EXISTS play_marks (slug TEXT NOT NULL, voter TEXT NOT NULL, day TEXT NOT NULL, req TEXT NOT NULL, PRIMARY KEY (slug, voter, day))',
  'CREATE INDEX IF NOT EXISTS play_marks_day ON play_marks (day)',
  'CREATE TABLE IF NOT EXISTS likes (slug TEXT NOT NULL, voter TEXT NOT NULL, PRIMARY KEY (slug, voter))',
  'CREATE TABLE IF NOT EXISTS rate_limits (day TEXT NOT NULL, key TEXT NOT NULL, kind TEXT NOT NULL, count INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (day, key, kind))',
]);
export const SQL = Object.freeze({
  // ?1 day, ?2 hashed client key, ?3 kind ('play' | 'like')
  rateGet: 'SELECT count FROM rate_limits WHERE day = ?1 AND key = ?2 AND kind = ?3',
  rateBump: 'INSERT INTO rate_limits (day, key, kind, count) VALUES (?1, ?2, ?3, 1) ON CONFLICT (day, key, kind) DO UPDATE SET count = count + 1',
  // ?1 slug, ?2 voter, ?3 day, ?4 per-request nonce
  markInsert: 'INSERT OR IGNORE INTO play_marks (slug, voter, day, req) VALUES (?1, ?2, ?3, ?4)',
  // ?1 slug, ?2 day, ?3 voter, ?4 nonce: increments only when this request's mark was the one inserted
  playBump: 'INSERT INTO play_days (slug, day, count) SELECT ?1, ?2, 1 WHERE EXISTS (SELECT 1 FROM play_marks WHERE slug = ?1 AND voter = ?3 AND day = ?2 AND req = ?4) ON CONFLICT (slug, day) DO UPDATE SET count = count + 1',
  // ?1 slug, ?2 voter
  likeAdd: 'INSERT OR IGNORE INTO likes (slug, voter) VALUES (?1, ?2)',
  likeRemove: 'DELETE FROM likes WHERE slug = ?1 AND voter = ?2',
  // ?1 slug
  likeCount: 'SELECT COUNT(*) AS likes FROM likes WHERE slug = ?1',
  // ?1 first day of the 7-day window (today - 6)
  statsPlays: 'SELECT slug, SUM(count) AS plays, SUM(CASE WHEN day >= ?1 THEN count ELSE 0 END) AS plays7d FROM play_days GROUP BY slug',
  statsLikes: 'SELECT slug, COUNT(*) AS likes FROM likes GROUP BY slug',
  // ?1 oldest day to keep
  pruneMarks: 'DELETE FROM play_marks WHERE day < ?1',
  pruneRates: 'DELETE FROM rate_limits WHERE day < ?1',
});
/* SQL:END */

// ---------------------------------------------------------------------------------------------
// Responses and errors
// ---------------------------------------------------------------------------------------------

const SECURITY_HEADERS = {
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
  'Referrer-Policy': 'no-referrer',
};

function jsonText(status, text, extraHeaders) {
  const headers = new Headers(SECURITY_HEADERS);
  headers.set('Content-Type', 'application/json; charset=utf-8');
  if (extraHeaders) for (const [k, v] of Object.entries(extraHeaders)) headers.set(k, v);
  return new Response(text, { status, headers });
}

function json(status, body, extraHeaders) {
  return jsonText(status, JSON.stringify(body), extraHeaders);
}

function binaryResponse(bytes, contentType, filename) {
  const headers = new Headers(SECURITY_HEADERS);
  headers.set('Content-Type', contentType);
  if (filename) headers.set('Content-Disposition', `attachment; filename="${filename}"`);
  return new Response(bytes, { status: 200, headers });
}

/** Every API error. Handlers throw it; routeApi() turns it into the JSON error response. */
export class ApiError extends Error {
  constructor(status, code, message, field = null, headers = undefined) {
    super(message);
    this.status = status;
    this.code = code;
    this.field = field;
    this.headers = headers;
  }
  toResponse() {
    return json(this.status, { error: { code: this.code, message: this.message, field: this.field } }, this.headers);
  }
}

const notFound = () => new ApiError(404, 'not_found', 'Not found.');
const methodNotAllowed = (allow) => new ApiError(405, 'method_not_allowed', 'Method not allowed.', null, { Allow: allow });
const statsUnavailable = () => new ApiError(503, 'stats_unavailable', 'Play counts and likes are not available right now.');
const unknownGame = () => new ApiError(404, 'unknown_game', 'There is no game with that slug.', 'slug');
const bodyTooLarge = (max) => new ApiError(413, 'too_large', `The request body is too large. The limit is ${max / 1024} KB.`);
const badBody = (message, field = null) => new ApiError(400, 'invalid_field', message, field);
const romBanned = () => new ApiError(403, 'rom_banned', "This ROM was removed from the library and can't be submitted again.", 'rom');

// ---------------------------------------------------------------------------------------------
// Small pure helpers
// ---------------------------------------------------------------------------------------------

function toHex(buffer) {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  let out = '';
  for (let i = 0; i < bytes.length; i++) out += bytes[i].toString(16).padStart(2, '0');
  return out;
}

function randomHex(bytes) {
  const b = new Uint8Array(bytes);
  crypto.getRandomValues(b);
  return toHex(b);
}

export async function sha256Hex(data) {
  const input = typeof data === 'string' ? new TextEncoder().encode(data) : data;
  return toHex(await crypto.subtle.digest('SHA-256', input));
}

export function utcDay(ms) {
  return new Date(ms).toISOString().slice(0, 10);
}

/** `<Date.now() in base36>-<8 random hex chars>` */
export function generateId(nowMs) {
  return `${Math.floor(nowMs).toString(36)}-${randomHex(4)}`;
}

export function isValidId(id) {
  return typeof id === 'string' && ID_PATTERN.test(id);
}

function isValidSlug(slug) {
  return typeof slug === 'string' && slug.length <= SLUG_MAX && SLUG_PATTERN.test(slug);
}

function isValidVoter(voter) {
  return typeof voter === 'string' && VOTER_PATTERN.test(voter);
}

function isFile(v) {
  return v !== null && typeof v === 'object' && typeof v.arrayBuffer === 'function' && typeof v.size === 'number';
}

/** SHA-256 of client IP + UTC day: the only form in which a client is ever stored. */
async function clientDayHash(request, day) {
  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
  return sha256Hex(ip + day);
}

/**
 * Constant-time token check. Both sides are hashed first so the comparison always runs over
 * 32 bytes and leaks neither the token nor its length through timing.
 */
export async function constantTimeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const enc = new TextEncoder();
  const [ha, hb] = await Promise.all([
    crypto.subtle.digest('SHA-256', enc.encode(a)),
    crypto.subtle.digest('SHA-256', enc.encode(b)),
  ]);
  const x = new Uint8Array(ha);
  const y = new Uint8Array(hb);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

// ---------------------------------------------------------------------------------------------
// Moderation: the word lists, the matcher, the hidden-character rule and the review flags.
// tools/moderation.py is the Python copy (it reads the lists out of the block below), and
// tests/moderation-cases.json runs against both so the two matchers cannot drift.
//
// Matching: a copy of the text is normalised (NFKD, combining marks dropped, lowercased,
// look-alikes mapped), split into letter-only tokens, runs of single-letter tokens are joined
// ("f u n" -> "fun") and runs of the same letter collapsed ("cooool" -> "col"). A term matches a
// whole token, optionally with one of MATCH_SUFFIXES; multi-word terms match consecutive tokens.
// A `!` counts as an `i` only when a letter follows it, so a sentence's final `!` stays punctuation.
//
// Collapsing makes some ordinary words equal a term. ALLOWED_SPELLINGS lists the ones worth
// keeping: a word written plainly (no look-alikes, not spelled out letter by letter) with exactly
// one of those spellings matches nothing. Any other way of writing it is still matched.
// ---------------------------------------------------------------------------------------------

// The moderation word lists, already in the matcher's normal form. Server-side only: never move them into browser code.
/* MODERATION:BEGIN */
export const BLOCKED_TERMS = [
  "niger", "niga", "sandniger", "fagot", "fag", "trany", "shemale", "kike", "gok", "wetback",
  "beaner", "raghead", "towelhead", "jigabo", "porchmonkey", "junglebuny", "paki", "fuck", "fuk",
  "fck", "fcuk", "phuck", "motherfucker", "fuckface", "fuckhead", "fuckwit", "fucktard",
  "clusterfuck", "mindfuck", "cunt", "cocksucker", "porn", "porno", "pornography", "pornhub",
  "xvideos", "xhamster", "hentai", "blowjob", "handjob", "rimjob", "cumshot", "creampie", "bukake",
  "gangbang", "dildo", "butplug", "depthroat", "fisting", "jiz", "milf", "clit", "slut", "whore",
  "rapist", "molest", "molestation", "pedo", "pedophile", "pedophilia", "paedo", "paedophile",
  "incest", "bestiality", "zophile", "zophilia", "necrophilia", "lolicon", "loli", "shotacon",
  "sand niger", "porch monkey", "heil hitler", "sieg heil",
  "white genocide", "gas the jews", "kil al jews", "blow job", "hand job", "gang bang"
];
export const FLAGGED_TERMS = [
  "shit", "shity", "bulshit", "horseshit", "damn", "godamn", "damit", "crap", "pis", "arse",
  "ashole", "dumbas", "jackas", "badas", "bitch", "bastard", "dick", "dickhead", "cock", "prick",
  "pusy", "twat", "tit", "tity", "tities", "bobies", "wank", "wanker", "bolocks", "buger",
  "douche", "douchebag", "turd", "wtf", "stfu", "gtfo", "sex", "sexy", "horny", "nude", "nsfw",
  "boner", "orgasm", "erection", "thresome", "penis", "vagina", "anal", "anus", "cum", "semen",
  "sperm", "masturbate", "masturbation", "fap", "hoker", "skank", "thot", "cuck", "cuckold",
  "smegma", "quef", "mofo", "onlyfans", "hitler", "nazi", "swastika", "kys", "negro", "chink",
  "jap", "honky", "squaw", "redskin", "homo", "lesbo", "dyke", "ladyboy", "sodomite", "mongoloid",
  "spastic", "spaz", "tard", "wop", "dago", "kraut", "goliwog", "shota", "kil yourself",
  "ku klux klan", "rape", "retard", "white power", "jungle buny"
];
export const COMMERCIAL_TERMS = [
  "nintendo", "pokemon", "zelda", "super mario", "mario", "yoshi", "kirby", "metroid",
  "donkey kong", "star fox", "fire emblem", "animal crosing", "splaton", "tetris", "sega",
  "sonic the hedgehog", "capcom", "mega man", "megaman", "stret fighter", "resident evil",
  "konami", "castlevania", "metal gear", "mortal kombat", "final fantasy", "dragon quest",
  "square enix", "atari", "pac man", "pacman", "space invaders", "namco", "bandai", "activision",
  "cal of duty", "ubisoft", "electronic arts", "minecraft", "fortnite", "roblox",
  "grand theft auto", "tomb raider", "crash bandicot", "kingdom hearts", "digimon", "bomberman",
  "angry birds", "candy crush", "disney", "star wars", "playstation", "xbox", "warcraft",
  "starcraft", "skyrim", "genshin impact", "harvest mon"
];
export const ALLOWED_SPELLINGS = ["niger"];
/* MODERATION:END */

const LETTER = /^\p{L}$/u;
const COMBINING_MARKS = /\p{M}/gu;
// Rule 1a: format characters, private-use characters, or three combining marks in a row. A ZWJ
// is allowed right after an emoji, including one followed by a variation selector or a
// skin-tone modifier, so joined emoji such as flags and professions still work.
const HIDDEN_CHARS = /\p{Co}|\p{M}{3,}|(?<!\p{Extended_Pictographic}[\uFE0F\u{1F3FB}-\u{1F3FF}]?)\u200D|(?!\u200D)\p{Cf}/u;
const EMAIL_IN_TEXT = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/;
const PHONE_IN_TEXT = /(?:\+ ?)?\(?[0-9](?:[ .()-]*[0-9]){8,}/;
const NUMERIC_LABEL = /^(?:[0-9]+|0x[0-9a-f]*)$/;

const ROM_TITLE_REJECTED = "This ROM's built-in title contains language we can't list.";
const NOTE_EMAIL = 'Looks like it contains an email address.';
const NOTE_PHONE = 'Looks like it contains a phone number.';
const NOTE_IP_HOST = 'The link points at an IP address instead of a domain name.';
const NOTE_PUNYCODE = 'The link uses a punycode (xn--) or non-ASCII domain name, which can imitate another site.';
const NOTE_SHORTENER = 'The link goes through a link shortener, so its real destination is hidden.';

/** Runs of the same character become one: "cooool" -> "col". */
export function collapseRepeats(token) {
  let out = '';
  let prev = '';
  for (const ch of token) {
    if (ch !== prev) out += ch;
    prev = ch;
  }
  return out;
}

const NO_SPELLINGS = new Set();

/**
 * The comparable tokens of a text (see the section comment). One pass; no per-term work. A word
 * written plainly as one of the `allowed` spellings leaves an empty token: it matches no term,
 * and still keeps its neighbours apart.
 */
export function moderationTokens(text, allowed = NO_SPELLINGS) {
  const chars = [...text.normalize('NFKD').replace(COMBINING_MARKS, '').toLowerCase()];
  const raw = [];
  let cur = '';
  let plain = true; // no look-alike has been mapped into `cur`
  const endToken = () => {
    if (cur) raw.push(plain && allowed.has(cur) ? '' : cur);
    cur = '';
    plain = true;
  };
  for (let i = 0; i < chars.length;) {
    const ch = chars[i];
    if (ch === '!') {
      let j = i;
      while (chars[j] === '!') j++;
      const next = chars[j];
      if (next !== undefined && (LETTER.test(next) || LOOKALIKES.has(next))) {
        cur += 'i'.repeat(j - i);
        plain = false;
      } else endToken();
      i = j;
      continue;
    }
    const mapped = LOOKALIKES.get(ch) || ch;
    if (LETTER.test(mapped)) {
      cur += mapped;
      if (mapped !== ch) plain = false;
    } else endToken();
    i++;
  }
  endToken();

  const joined = [];
  let run = '';
  for (const t of raw) {
    if ([...t].length === 1) { run += t; continue; }
    if (run) { joined.push(run); run = ''; }
    joined.push(t);
  }
  if (run) joined.push(run);
  return joined.map(collapseRepeats);
}

/** Whole-token matching of one word list. `find(tokens)` returns the first term found, or null. */
export function createMatcher(terms) {
  const single = new Map(); // token (with any suffix) -> term
  const multi = new Map(); // first token -> [{ term, middle, last: Set of last-token forms }]
  for (const term of terms) {
    const toks = moderationTokens(term);
    if (toks.length === 0) continue;
    const lastTok = toks[toks.length - 1];
    const last = new Set([lastTok, ...MATCH_SUFFIXES.map((s) => collapseRepeats(lastTok + s))]);
    if (toks.length === 1) {
      for (const v of last) if (!single.has(v)) single.set(v, term);
    } else {
      if (!multi.has(toks[0])) multi.set(toks[0], []);
      multi.get(toks[0]).push({ term, middle: toks.slice(1, -1), last });
    }
  }
  return {
    find(tokens) {
      for (let i = 0; i < tokens.length; i++) {
        const hit = single.get(tokens[i]);
        if (hit !== undefined) return hit;
        for (const m of multi.get(tokens[i]) || []) {
          const end = i + 1 + m.middle.length;
          if (end < tokens.length && m.middle.every((t, k) => tokens[i + 1 + k] === t) && m.last.has(tokens[end])) return m.term;
        }
      }
      return null;
    },
  };
}

/**
 * The three matchers for a set of lists ({ blocked, flagged, commercial } arrays of terms), and
 * the set of `allowed` spellings (optional) to tokenise the screened text with.
 */
export function buildWordFilter(lists) {
  return {
    blocked: createMatcher(lists.blocked),
    flagged: createMatcher(lists.flagged),
    commercial: createMatcher(lists.commercial),
    allowed: new Set(lists.allowed || []),
  };
}

// Built once per isolate.
const WORD_FILTER = buildWordFilter({
  blocked: BLOCKED_TERMS, flagged: FLAGGED_TERMS, commercial: COMMERCIAL_TERMS, allowed: ALLOWED_SPELLINGS,
});

export function hasHiddenChars(text) {
  return HIDDEN_CHARS.test(text);
}

export function contactNote(text) {
  if (EMAIL_IN_TEXT.test(text)) return NOTE_EMAIL;
  if (PHONE_IN_TEXT.test(text)) return NOTE_PHONE;
  return null;
}

/** Why a (valid https) link deserves a second look, or null. */
export function linkNote(value) {
  let host;
  try { host = new URL(value).hostname.replace(/\.+$/, ''); } catch (_) { return null; }
  const labels = host.split('.');
  if (host.includes(':') || host.startsWith('[') || NUMERIC_LABEL.test(labels[labels.length - 1])) return NOTE_IP_HOST;
  if (/[^\x00-\x7F]/.test(host) || labels.some((l) => l.startsWith('xn--'))) return NOTE_PUNYCODE;
  if (LINK_SHORTENERS.has(host.startsWith('www.') ? host.slice(4) : host)) return NOTE_SHORTENER;
  return null;
}

/**
 * Screens one text value: throws 400 content_rejected (never echoing the text) on a blocked term,
 * and returns the review flags for it: crude language, a commercial name (`commercial`), contact
 * details (`contact`).
 */
function screenText(value, field, rejectMessage, words, { commercial = false, contact = false } = {}) {
  const tokens = moderationTokens(value, words.allowed);
  if (words.blocked.find(tokens) !== null) throw new ApiError(400, 'content_rejected', rejectMessage, field);
  const flags = [];
  const crude = words.flagged.find(tokens);
  if (crude !== null) flags.push({ type: 'language', field, note: `Contains crude language ("${crude}").` });
  const name = commercial ? words.commercial.find(tokens) : null;
  if (name !== null) flags.push({ type: 'commercial_title', field, note: `Looks like the name of a commercial game or publisher ("${name}").` });
  const reach = contact ? contactNote(value) : null;
  if (reach !== null) flags.push({ type: 'contact_info', field, note: reach });
  return flags;
}

// ---------------------------------------------------------------------------------------------
// Validation: ROM header, cover PNG, submission fields
// ---------------------------------------------------------------------------------------------

function decodeAscii(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i];
    if (b === 0) break;
    s += b >= 0x20 && b < 0x7F ? String.fromCharCode(b) : '?';
  }
  return s.replace(/\s+$/, '');
}

/** The header title of a colour cart, read exactly as tools/gbrom.py `_parse_title` does. */
export function romHeaderTitle(bytes) {
  const area = bytes.subarray(0x134, 0x143);
  const code = area.subarray(11, 15);
  let nulEarly = false;
  for (let i = 0; i < 11; i++) if (area[i] === 0) { nulEarly = true; break; }
  let codeLooksLikeMaker = code.length === 4;
  for (let i = 0; i < code.length; i++) {
    const c = code[i];
    if (!((c >= 0x30 && c <= 0x39) || (c >= 0x41 && c <= 0x5A))) codeLooksLikeMaker = false;
  }
  return decodeAscii(nulEarly && codeLooksLikeMaker ? area.subarray(0, 11) : area);
}

/**
 * Checks ROM bytes against the upload rules, in order; only the header is inspected.
 * Returns { ok: true, sizeBytes, cgb, headerTitle } or { ok: false, rule, message }.
 */
export function validateRomBytes(bytes) {
  const size = bytes.length;
  const isPow2 = size > 0 && (size & (size - 1)) === 0;
  if (!isPow2 || size < ROM_MIN_BYTES || size > ROM_MAX_BYTES) {
    return { ok: false, rule: 'size', message: `The ROM must be a power-of-two size from 32 KiB to 2 MiB; this file is ${size} bytes.` };
  }
  const sizeCode = bytes[0x148];
  if (sizeCode > 6 || (ROM_MIN_BYTES << sizeCode) !== size) {
    return { ok: false, rule: 'size_code', message: `The ROM size in the header (byte 0x148 = 0x${sizeCode.toString(16).padStart(2, '0')}) does not match the file size of ${size} bytes.` };
  }
  for (let i = 0; i < NINTENDO_LOGO.length; i++) {
    if (bytes[0x104 + i] !== NINTENDO_LOGO[i]) {
      return { ok: false, rule: 'logo', message: 'The Nintendo logo bytes at 0x104-0x133 are wrong, so real hardware will not boot this ROM.' };
    }
  }
  let x = 0;
  for (let i = 0x134; i <= 0x14C; i++) x = (x - bytes[i] - 1) & 0xFF;
  if (bytes[0x14D] !== x) {
    return { ok: false, rule: 'checksum', message: 'The header checksum at 0x14D is wrong.' };
  }
  const flag = bytes[0x143];
  if (flag !== 0xC0 && flag !== 0x80) {
    return { ok: false, rule: 'cgb', message: 'This is not a Game Boy Color ROM: the CGB flag at 0x143 must be 0xC0 (colour only) or 0x80 (colour enhanced).' };
  }
  return { ok: true, sizeBytes: size, cgb: flag === 0xC0 ? 'only' : 'enhanced', headerTitle: romHeaderTitle(bytes) };
}

/** Returns { width, height } from a PNG's IHDR chunk, or null when the bytes are not a PNG. */
export function parsePngIhdr(bytes) {
  if (bytes.length < 24) return null;
  for (let i = 0; i < 8; i++) if (bytes[i] !== PNG_SIGNATURE[i]) return null;
  const len = ((bytes[8] << 24) | (bytes[9] << 16) | (bytes[10] << 8) | bytes[11]) >>> 0;
  if (len !== 13) return null;
  if (bytes[12] !== 0x49 || bytes[13] !== 0x48 || bytes[14] !== 0x44 || bytes[15] !== 0x52) return null; // "IHDR"
  const width = ((bytes[16] << 24) | (bytes[17] << 16) | (bytes[18] << 8) | bytes[19]) >>> 0;
  const height = ((bytes[20] << 24) | (bytes[21] << 16) | (bytes[22] << 8) | bytes[23]) >>> 0;
  return { width, height };
}

/** Returns { ok: true, sizeBytes } or { ok: false, message }. */
export function validateCoverBytes(bytes) {
  if (bytes.length === 0) return { ok: false, message: 'The cover image is empty.' };
  if (bytes.length > COVER_MAX_BYTES) {
    return { ok: false, message: `The cover must be at most 200 KB; this one is ${bytes.length} bytes.` };
  }
  const ihdr = parsePngIhdr(bytes);
  if (!ihdr) return { ok: false, message: 'The cover must be a PNG image.' };
  if (ihdr.width !== COVER_WIDTH || ihdr.height !== COVER_HEIGHT) {
    return { ok: false, message: `The cover must be exactly 160x144 pixels; this one is ${ihdr.width}x${ihdr.height}.` };
  }
  return { ok: true, sizeBytes: bytes.length };
}

const CONTROL_CHARS = /[\u0000-\u001F\u007F-\u009F]/;
const CONTROL_CHARS_EXCEPT_NEWLINE = /[\u0000-\u0009\u000B-\u001F\u007F-\u009F]/;
const EMAIL_SHAPE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function fieldError(field, message) {
  return new ApiError(400, 'invalid_field', message, field);
}

/**
 * Returns the cleaned string, or undefined for an absent/empty optional field. Throws ApiError.
 * `visible` applies rule 1a (no invisible or unusual characters) to free text.
 */
function cleanText(meta, field, label, { required, max, multiline = false, visible = false }) {
  const raw = meta[field];
  if (raw === undefined || raw === null) {
    if (required) throw fieldError(field, `${label} is required.`);
    return undefined;
  }
  if (typeof raw !== 'string') throw fieldError(field, `${label} must be text.`);
  const value = raw.normalize('NFC').trim();
  if (value === '') {
    if (required) throw fieldError(field, `${label} is required.`);
    return undefined;
  }
  if ((multiline ? CONTROL_CHARS_EXCEPT_NEWLINE : CONTROL_CHARS).test(value)) {
    throw fieldError(field, multiline
      ? `${label} contains control characters; only plain line breaks are allowed.`
      : `${label} contains control characters or line breaks.`);
  }
  // UTF-16 units, the same count the upload page (String.length) and tools/submission.py use.
  if (value.length > max) throw fieldError(field, `${label} must be at most ${max} characters.`);
  if (visible && hasHiddenChars(value)) throw fieldError(field, `${label} contains invisible or unusual characters. Please retype it.`);
  return value;
}

function cleanUrl(meta, field, label) {
  const value = cleanText(meta, field, label, { required: false, max: 200 });
  if (value === undefined) return undefined;
  let url;
  try {
    if (/\s/.test(value)) throw new Error('whitespace');
    url = new URL(value);
  } catch (_) {
    throw fieldError(field, `${label} must be an https:// link.`);
  }
  if (url.protocol !== 'https:' || !url.hostname) throw fieldError(field, `${label} must be an https:// link.`);
  if (url.username || url.password) throw fieldError(field, `${label} must not contain a user name or password.`);
  return value;
}

const reworded = (label) => `Please choose different wording for the ${label}.`;

/**
 * Validates and normalises the `meta` object, field by field in the order of the upload form;
 * the first failure wins. Returns the cleaned fields plus `flags` (the review flags, possibly
 * empty); throws ApiError(400 invalid_field or content_rejected).
 */
export function validateMeta(meta, words = WORD_FILTER) {
  if (meta === null || typeof meta !== 'object' || Array.isArray(meta)) {
    throw fieldError('meta', 'The submission details are missing or malformed.');
  }
  const out = {};
  const flags = [];
  const link = (field, value) => {
    const note = linkNote(value);
    if (note !== null) flags.push({ type: 'link', field, note });
  };
  out.title = cleanText(meta, 'title', 'Title', { required: true, max: 60, visible: true });
  flags.push(...screenText(out.title, 'title', reworded('title'), words, { commercial: true }));
  out.description = cleanText(meta, 'description', 'Description', { required: true, max: 280, multiline: true, visible: true });
  flags.push(...screenText(out.description, 'description', reworded('description'), words, { contact: true }));
  out.creatorName = cleanText(meta, 'creatorName', 'Creator name', { required: true, max: 40, visible: true });
  flags.push(...screenText(out.creatorName, 'creatorName', reworded('creator name'), words));
  const creatorUrl = cleanUrl(meta, 'creatorUrl', 'Creator link');
  if (creatorUrl !== undefined) {
    out.creatorUrl = creatorUrl;
    link('creatorUrl', creatorUrl);
  }

  const rawTags = meta.tags;
  if (!Array.isArray(rawTags)) throw fieldError('tags', 'Pick 1 to 3 tags.');
  const tags = [];
  for (const t of rawTags) {
    if (typeof t !== 'string') throw fieldError('tags', 'Tags must be text.');
    const tag = t.normalize('NFC').trim().toLowerCase();
    if (!TAGS.includes(tag)) throw fieldError('tags', `Unknown tag "${tag.slice(0, 20)}".`);
    if (!tags.includes(tag)) tags.push(tag);
  }
  if (tags.length < 1 || tags.length > 3) throw fieldError('tags', 'Pick 1 to 3 tags.');
  out.tags = tags;

  const sourceUrl = cleanUrl(meta, 'sourceUrl', 'Source link');
  if (sourceUrl !== undefined) {
    out.sourceUrl = sourceUrl;
    link('sourceUrl', sourceUrl);
  }
  const license = cleanText(meta, 'license', 'License', { required: false, max: 40, visible: true });
  if (license !== undefined) {
    out.license = license;
    flags.push(...screenText(license, 'license', reworded('license'), words));
  }
  const concept = cleanText(meta, 'concept', 'Concept', { required: false, max: 600, multiline: true, visible: true });
  if (concept !== undefined) {
    out.concept = concept;
    flags.push(...screenText(concept, 'concept', reworded('concept'), words, { contact: true }));
  }

  const v = meta.verifiedOnChromatic;
  if (v !== undefined && typeof v !== 'boolean') throw fieldError('verifiedOnChromatic', '"Verified on Chromatic" must be true or false.');
  out.verifiedOnChromatic = v === true;

  const email = cleanText(meta, 'contactEmail', 'Contact email', { required: true, max: 120 });
  if (!EMAIL_SHAPE.test(email)) throw fieldError('contactEmail', 'Contact email does not look like an email address.');
  out.contactEmail = email;

  if (meta.confirmOriginal !== true) {
    throw fieldError('confirmOriginal', 'Please confirm that this is your original game or that you have the right to share it.');
  }
  out.flags = flags;
  return out;
}

/** The review flags of a valid ROM's header title; throws content_rejected (field rom). */
export function screenRomTitle(headerTitle, words = WORD_FILTER) {
  return screenText(headerTitle, 'rom', ROM_TITLE_REJECTED, words, { commercial: true });
}

/** The stored submission record: fixed key order, optional fields omitted when empty. */
export function buildRecord(id, receivedAt, meta, rom, cover, flags = []) {
  const record = {
    id,
    receivedAt,
    title: meta.title,
    description: meta.description,
    creator: meta.creatorUrl ? { name: meta.creatorName, url: meta.creatorUrl } : { name: meta.creatorName },
    tags: meta.tags,
  };
  if (meta.sourceUrl) record.sourceUrl = meta.sourceUrl;
  if (meta.license) record.license = meta.license;
  if (meta.concept) record.concept = meta.concept;
  record.verifiedOnChromatic = meta.verifiedOnChromatic;
  record.contactEmail = meta.contactEmail;
  record.rom = { sizeBytes: rom.sizeBytes, sha256: rom.sha256, cgb: rom.cgb, headerTitle: rom.headerTitle };
  record.cover = { sizeBytes: cover.sizeBytes };
  if (flags.length) record.flags = flags;
  return record;
}

/** The Discord webhook payload for a new submission. Never includes the contact email. */
export function discordMessage(record) {
  const kb = Math.round(record.rom.sizeBytes / 1024);
  return {
    content: `New Brew Retro submission: ${record.title} by ${record.creator.name} (${kb} KB), id ${record.id}`,
    allowed_mentions: { parse: [] }, // a title like "@everyone" must not ping anyone
  };
}

/** The Discord webhook payload for a new report. Never includes the details or the email. */
export function discordReportMessage(report) {
  return {
    content: `New Brew Retro report: ${report.slug} (${report.reason}), id ${report.id}`,
    allowed_mentions: { parse: [] },
  };
}

// ---------------------------------------------------------------------------------------------
// Storage: the live catalog (games.json via ASSETS), the KV queue, the D1 stats tables
// ---------------------------------------------------------------------------------------------

/** The catalog's games array, read through ASSETS. Throws when games.json cannot be read. */
async function fetchCatalogGames(request, env) {
  const res = await env.ASSETS.fetch(new Request(new URL('/games.json', request.url)));
  if (!res.ok) throw new Error(`games.json fetch failed: ${res.status}`);
  const catalog = await res.json();
  return catalog && Array.isArray(catalog.games) ? catalog.games : [];
}

async function catalogHasSha(request, env, sha) {
  if (!env.ASSETS || typeof env.ASSETS.fetch !== 'function') return false;
  try {
    const games = await fetchCatalogGames(request, env);
    return games.some((g) => g && g.rom && typeof g.rom.sha256 === 'string' && g.rom.sha256.toLowerCase() === sha);
  } catch (err) {
    // Fail open: review.py re-checks against the catalog when approving.
    console.error('games.json read failed', err);
    return false;
  }
}

// KV keys: sub:<id> (record JSON, list summary in its metadata), rom:<id>, cover:<id>,
// sha:<sha256> -> <id> (pending-duplicate index), ban:<sha256> (a banned ROM, { at, reason? } as
// value and metadata), rep:<id> (a report, its summary in the metadata), and the per-client daily
// counters rl:<day>:<client hash> (submissions) and rlr:<day>:<client hash> (reports), 2-day TTL.

/** Counts the keys under `prefix`, stopping once `stopAt` is reached. */
async function countKeys(kv, prefix, stopAt) {
  let count = 0;
  let cursor;
  do {
    const page = await kv.list({ prefix, cursor });
    count += page.keys.length;
    if (count >= stopAt) return count;
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  return count;
}

/** Every key under `prefix` as [name without the prefix, metadata], following the cursor. */
async function listKeys(kv, prefix) {
  const out = [];
  let cursor;
  do {
    const page = await kv.list({ prefix, cursor });
    for (const key of page.keys) out.push([key.name.slice(prefix.length), key.metadata || {}]);
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  return out;
}

/** Sorts list items oldest first by `timeKey`, then by `idKey`. */
function oldestFirst(items, timeKey, idKey) {
  return items.sort((a, b) => {
    const ta = a[timeKey] || '';
    const tb = b[timeKey] || '';
    if (ta !== tb) return ta < tb ? -1 : 1;
    return a[idKey] < b[idKey] ? -1 : a[idKey] > b[idKey] ? 1 : 0;
  });
}

async function listSubmissions(kv) {
  const items = (await listKeys(kv, 'sub:')).map(([id, m]) => ({
    id,
    title: m.title ?? null,
    creatorName: m.creatorName ?? null,
    receivedAt: m.receivedAt ?? null,
    sizeBytes: m.sizeBytes ?? null,
    sha256: m.sha256 ?? null,
    flags: m.flags ?? 0,
  }));
  return oldestFirst(items, 'receivedAt', 'id');
}

async function listBans(kv) {
  const items = (await listKeys(kv, 'ban:')).map(([sha256, m]) => ({ sha256, at: m.at ?? null, reason: m.reason ?? null }));
  return oldestFirst(items, 'at', 'sha256');
}

async function listReports(kv) {
  const items = (await listKeys(kv, 'rep:')).map(([id, m]) => ({
    id, slug: m.slug ?? null, reason: m.reason ?? null, receivedAt: m.receivedAt ?? null,
  }));
  return oldestFirst(items, 'receivedAt', 'id');
}

/** A per-client daily counter: `<prefix>:<day>:<client hash>` and how many it has used today. */
async function readDailyCount(kv, request, prefix, nowMs) {
  const day = utcDay(nowMs);
  const key = `${prefix}:${day}:${await clientDayHash(request, day)}`;
  return { key, used: parseInt((await kv.get(key)) || '0', 10) || 0 };
}

function bumpDailyCount(kv, counter) {
  return kv.put(counter.key, String(counter.used + 1), { expirationTtl: RATE_LIMIT_TTL_SECONDS });
}

// A sha: index entry counts as a duplicate only while its submission exists. An entry left behind
// by a store that failed part-way would otherwise refuse that ROM forever, so a stale one is
// cleared here. "Stale" needs the age check: KV is eventually consistent, so a submission stored
// moments ago elsewhere can have its sha: entry visible before its sub: record.
async function isPendingDuplicate(kv, sha, nowMs) {
  const id = await kv.get(`sha:${sha}`);
  if (id === null) return false;
  if (!isValidId(id)) {
    await kv.delete(`sha:${sha}`);
    return false;
  }
  if ((await kv.get(`sub:${id}`)) !== null) return true;
  const storedAtMs = parseInt(id.split('-')[0], 36);
  if (nowMs - storedAtMs < ORPHAN_INDEX_MIN_AGE_MS) return true;
  await kv.delete(`sha:${sha}`);
  await kv.delete(`rom:${id}`);
  await kv.delete(`cover:${id}`);
  return false;
}

async function deleteSubmission(kv, id) {
  const text = await kv.get(`sub:${id}`);
  if (text === null) return false;
  let sha = null;
  try { sha = JSON.parse(text).rom.sha256; } catch (_) { /* record damaged; still delete the rest */ }
  if (typeof sha === 'string' && SHA256_PATTERN.test(sha)) {
    if ((await kv.get(`sha:${sha}`)) === id) await kv.delete(`sha:${sha}`);
  }
  await kv.delete(`rom:${id}`);
  await kv.delete(`cover:${id}`);
  await kv.delete(`sub:${id}`);
  return true;
}

// Per-isolate stats state, keyed on the binding objects so a new binding (or a test's fake)
// starts fresh.
const statsState = { schemaDb: null, schemaPromise: null, slugAssets: null, slugAt: 0, slugs: null, lastPruneAt: -Infinity };

/** Forgets the per-isolate schema, slug and prune state; the browser tests call it between cases. */
export function resetStatsState() {
  statsState.schemaDb = null;
  statsState.schemaPromise = null;
  statsState.slugAssets = null;
  statsState.slugAt = 0;
  statsState.slugs = null;
  statsState.lastPruneAt = -Infinity;
}

/** Creates the tables once per isolate (per DB binding). A failure is retried on the next request. */
function ensureSchema(db) {
  if (statsState.schemaDb !== db || !statsState.schemaPromise) {
    statsState.schemaDb = db;
    statsState.schemaPromise = db.batch(SQL_SCHEMA.map((s) => db.prepare(s))).then(() => undefined);
    statsState.schemaPromise.catch(() => {
      if (statsState.schemaDb === db) statsState.schemaPromise = null;
    });
  }
  return statsState.schemaPromise;
}

/** The set of catalog slugs, cached for 60 s. */
async function catalogSlugs(request, env, nowMs) {
  if (statsState.slugs && statsState.slugAssets === env.ASSETS && nowMs - statsState.slugAt < SLUG_CACHE_MS && nowMs >= statsState.slugAt) {
    return statsState.slugs;
  }
  const slugs = new Set();
  for (const g of await fetchCatalogGames(request, env)) if (g && typeof g.slug === 'string') slugs.add(g.slug);
  statsState.slugs = slugs;
  statsState.slugAssets = env.ASSETS;
  statsState.slugAt = nowMs;
  return slugs;
}

/** Deletes old play marks and rate-limit rows, at most once per isolate per hour, in waitUntil. */
function maybePrune(db, ctx, nowMs) {
  if (nowMs - statsState.lastPruneAt < PRUNE_EVERY_MS) return;
  if (!ctx || typeof ctx.waitUntil !== 'function') return;
  statsState.lastPruneAt = nowMs;
  const keepFrom = utcDay(nowMs - PRUNE_AFTER_DAYS * DAY_MS);
  const job = db.batch([db.prepare(SQL.pruneMarks).bind(keepFrom), db.prepare(SQL.pruneRates).bind(keepFrom)])
    .catch((err) => console.error('stats prune failed', err));
  ctx.waitUntil(job);
}

async function buildStats(db, nowMs) {
  await ensureSchema(db);
  const since = utcDay(nowMs - 6 * DAY_MS);
  const [plays, likes] = await db.batch([db.prepare(SQL.statsPlays).bind(since), db.prepare(SQL.statsLikes)]);
  const games = {};
  const entry = (slug) => games[slug] || (games[slug] = { plays: 0, plays7d: 0, likes: 0 });
  for (const r of (plays && plays.results) || []) {
    const e = entry(r.slug);
    e.plays = Number(r.plays) || 0;
    e.plays7d = Number(r.plays7d) || 0;
  }
  for (const r of (likes && likes.results) || []) entry(r.slug).likes = Number(r.likes) || 0;
  return { games, generatedAt: new Date(nowMs).toISOString() };
}

// ---------------------------------------------------------------------------------------------
// JSON request bodies (reports, bans, plays, likes)
// ---------------------------------------------------------------------------------------------

/**
 * Reads a request body as UTF-8 text, never more than `max` bytes (+1 to detect overflow).
 * Returns null when the body is larger than `max`; throws on invalid UTF-8.
 */
async function readCappedText(request, max) {
  const body = request.body;
  if (body && typeof body.getReader === 'function') {
    const reader = body.getReader();
    const chunks = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > max) {
        try { await reader.cancel(); } catch (_) { /* ignore */ }
        return null;
      }
      chunks.push(value);
    }
    const out = new Uint8Array(total);
    let off = 0;
    for (const c of chunks) { out.set(c, off); off += c.byteLength; }
    return new TextDecoder('utf-8', { fatal: true }).decode(out);
  }
  if (body === null) return '';
  const buf = new Uint8Array(await request.arrayBuffer());
  if (buf.byteLength > max) return null;
  return new TextDecoder('utf-8', { fatal: true }).decode(buf);
}

/**
 * The shared front half of every JSON route: at most `max` bytes (by Content-Length and by the
 * bytes actually read), Content-Type application/json, a JSON object with only `fields`.
 */
async function readJsonObject(request, max, fields) {
  const lenHeader = request.headers.get('Content-Length');
  if (lenHeader !== null) {
    const t = lenHeader.trim();
    if (!/^\d+$/.test(t) || Number(t) > max) throw bodyTooLarge(max);
  }
  const ctype = (request.headers.get('Content-Type') || '').split(';')[0].trim().toLowerCase();
  if (ctype !== 'application/json') throw badBody('Send the body as JSON with Content-Type: application/json.');
  let text;
  try {
    text = await readCappedText(request, max);
  } catch (_) {
    throw badBody('The request body is not valid UTF-8 JSON.');
  }
  if (text === null) throw bodyTooLarge(max);
  let body;
  try {
    body = JSON.parse(text);
  } catch (_) {
    throw badBody('The request body is not valid JSON.');
  }
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    throw badBody('The request body must be a JSON object.');
  }
  for (const key of Object.keys(body)) {
    if (!fields.includes(key)) throw badBody(`Unknown field "${key.slice(0, 40)}".`, key.slice(0, 40));
  }
  return body;
}

/** The `slug` of a JSON body: required text of the slug shape (else 404 unknown_game). */
function bodySlug(body) {
  if (!('slug' in body)) throw badBody('slug is required.', 'slug');
  if (typeof body.slug !== 'string') throw badBody('slug must be text.', 'slug');
  if (!isValidSlug(body.slug)) throw unknownGame();
  return body.slug;
}

/** Posts a message to the Discord webhook, when one is configured, without delaying the answer. */
function announce(env, ctx, deps, message) {
  const hook = env.DISCORD_WEBHOOK_URL;
  if (typeof hook !== 'string' || hook === '') return;
  const notify = deps.fetch(hook, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(message),
  }).then((res) => {
    if (!res.ok) console.error('Discord webhook returned', res.status);
  }).catch((err) => console.error('Discord webhook failed', err));
  if (ctx && typeof ctx.waitUntil === 'function') ctx.waitUntil(notify);
}

// ---------------------------------------------------------------------------------------------
// POST /api/submissions
// ---------------------------------------------------------------------------------------------

async function handleSubmit(request, env, ctx, deps) {
  // 1. Size guard before touching the body.
  const lenHeader = request.headers.get('Content-Length');
  const len = lenHeader !== null && /^\d+$/.test(lenHeader.trim()) ? Number(lenHeader.trim()) : NaN;
  if (!Number.isFinite(len) || len > MAX_BODY_BYTES) {
    throw new ApiError(413, 'too_large', 'The upload is too large or its size is unknown. The limit is 3 MiB in total.');
  }

  const kv = env.SUBMISSIONS;
  if (!kv) throw new ApiError(503, 'storage_unavailable', 'Submissions are not available right now. Please try again later.');

  // 2. Rate limit (checked here, counted only after a successful store).
  const nowMs = deps.now();
  const counter = await readDailyCount(kv, request, 'rl', nowMs);
  if (counter.used >= RATE_LIMIT_PER_DAY) {
    throw new ApiError(429, 'rate_limited', 'You have reached today\'s limit of 5 submissions. Please try again tomorrow (UTC).');
  }

  let form;
  try {
    form = await request.formData();
  } catch (_) {
    throw new ApiError(400, 'invalid_field', 'Expected multipart/form-data with rom, cover and meta parts.');
  }

  // 3. Honeypot: look successful, store nothing, count nothing.
  const honey = form.get('website');
  if (honey !== null && (typeof honey !== 'string' || honey.trim() !== '')) {
    return json(201, { id: generateId(nowMs) });
  }

  // 4. Meta, including the text rules (hidden characters, https links, blocked words, flags).
  const metaRaw = form.get('meta');
  let metaObj;
  try {
    if (typeof metaRaw !== 'string') throw new Error('meta is not a text part');
    metaObj = JSON.parse(metaRaw);
  } catch (_) {
    throw fieldError('meta', 'The submission details are missing or malformed.');
  }
  const meta = validateMeta(metaObj, deps.words);

  // 5. ROM: the header, the header title's wording, the ban list. Then the cover.
  const romPart = form.get('rom');
  if (!isFile(romPart)) throw new ApiError(400, 'invalid_rom', 'Attach the ROM as a .gbc file.', 'rom');
  if (romPart.size > ROM_MAX_BYTES || romPart.size < ROM_MIN_BYTES) {
    throw new ApiError(400, 'invalid_rom', `The ROM must be a power-of-two size from 32 KiB to 2 MiB; this file is ${romPart.size} bytes.`, 'rom');
  }
  const romBuf = await romPart.arrayBuffer();
  const romCheck = validateRomBytes(new Uint8Array(romBuf));
  if (!romCheck.ok) throw new ApiError(400, 'invalid_rom', romCheck.message, 'rom');
  const flags = [...meta.flags, ...screenRomTitle(romCheck.headerTitle, deps.words)];
  const sha = await sha256Hex(romBuf);
  if ((await kv.get(`ban:${sha}`)) !== null) throw romBanned();

  const coverPart = form.get('cover');
  if (!isFile(coverPart)) throw new ApiError(400, 'invalid_cover', 'Attach a cover image.', 'cover');
  if (coverPart.size > COVER_MAX_BYTES) {
    throw new ApiError(400, 'invalid_cover', `The cover must be at most 200 KB; this one is ${coverPart.size} bytes.`, 'cover');
  }
  const coverBuf = await coverPart.arrayBuffer();
  const coverCheck = validateCoverBytes(new Uint8Array(coverBuf));
  if (!coverCheck.ok) throw new ApiError(400, 'invalid_cover', coverCheck.message, 'cover');

  // 6. Duplicates: pending index first (one KV read), then the live catalog.
  if ((await isPendingDuplicate(kv, sha, nowMs)) || (await catalogHasSha(request, env, sha))) {
    throw new ApiError(409, 'duplicate', 'This exact ROM is already in the library or waiting for review.', 'rom');
  }

  // 7. Queue cap.
  if ((await countKeys(kv, 'sub:', QUEUE_MAX)) >= QUEUE_MAX) {
    throw new ApiError(503, 'queue_full', 'The review queue is full right now. Please try again in a few days.');
  }

  // 8. Store (index record last so a half-written submission never shows in the list).
  const id = generateId(nowMs);
  const receivedAt = new Date(nowMs).toISOString();
  const record = buildRecord(id, receivedAt, meta,
    { sizeBytes: romCheck.sizeBytes, sha256: sha, cgb: romCheck.cgb, headerTitle: romCheck.headerTitle },
    { sizeBytes: coverCheck.sizeBytes }, flags);
  const summary = {
    title: record.title, creatorName: record.creator.name, receivedAt, sizeBytes: romCheck.sizeBytes, sha256: sha, flags: flags.length,
  };

  await kv.put(`rom:${id}`, romBuf);
  await kv.put(`cover:${id}`, coverBuf);
  await kv.put(`sha:${sha}`, id);
  await kv.put(`sub:${id}`, JSON.stringify(record), { metadata: summary });
  await bumpDailyCount(kv, counter);
  announce(env, ctx, deps, discordMessage(record));
  return json(201, { id });
}

// ---------------------------------------------------------------------------------------------
// POST /api/reports
// ---------------------------------------------------------------------------------------------

const REPORT_FIELDS = Object.freeze(['slug', 'reason', 'details', 'contactEmail', 'website']);

async function handleReport(request, env, ctx, deps) {
  // 1. At most 2 KB of JSON with only the known fields.
  const body = await readJsonObject(request, REPORT_BODY_MAX, REPORT_FIELDS);
  const kv = env.SUBMISSIONS;
  if (!kv) throw new ApiError(503, 'storage_unavailable', 'Reports are not available right now. Please try again later.');

  // 2. Rate limit (checked here, counted only when a report is stored).
  const nowMs = deps.now();
  const counter = await readDailyCount(kv, request, 'rlr', nowMs);
  if (counter.used >= REPORTS_PER_DAY) {
    throw new ApiError(429, 'rate_limited', 'You have reached today\'s limit of 5 reports. Please try again tomorrow (UTC).');
  }

  // 3. Honeypot: look successful, store nothing, count nothing.
  const honey = body.website;
  if (honey !== undefined && honey !== null && (typeof honey !== 'string' || honey.trim() !== '')) {
    return json(201, { id: generateId(nowMs) });
  }

  // 4. Fields. The word lists do not apply: a report may need to quote what it is about.
  const slug = bodySlug(body);
  if (!REPORT_REASONS.includes(body.reason)) {
    throw badBody('Pick a reason: broken, not_original, offensive or other.', 'reason');
  }
  const details = cleanText(body, 'details', 'Details', { required: false, max: REPORT_DETAILS_MAX, multiline: true, visible: true }) || '';
  if (body.reason !== 'broken' && details.length < REPORT_DETAILS_MIN) {
    throw fieldError('details', 'Please describe the problem in at least 10 characters.');
  }
  const email = cleanText(body, 'contactEmail', 'Contact email', { required: false, max: 120 });
  if (email !== undefined && !EMAIL_SHAPE.test(email)) throw fieldError('contactEmail', 'Contact email does not look like an email address.');
  if (!(await catalogSlugs(request, env, nowMs)).has(slug)) throw unknownGame();

  // 5. Open-report cap.
  if ((await countKeys(kv, 'rep:', REPORTS_OPEN_MAX)) >= REPORTS_OPEN_MAX) {
    throw new ApiError(503, 'queue_full', 'Too many reports are waiting right now. Please try again in a few days.');
  }

  // 6. Store, count, announce.
  const id = generateId(nowMs);
  const receivedAt = new Date(nowMs).toISOString();
  const report = { id, receivedAt, slug, reason: body.reason, details };
  if (email !== undefined) report.contactEmail = email;
  await kv.put(`rep:${id}`, JSON.stringify(report), { metadata: { slug, reason: report.reason, receivedAt } });
  await bumpDailyCount(kv, counter);
  announce(env, ctx, deps, discordReportMessage(report));
  return json(201, { id });
}

// ---------------------------------------------------------------------------------------------
// /api/admin/submissions, /api/admin/bans, /api/admin/reports
// ---------------------------------------------------------------------------------------------

/** Throws unless the request carries the admin token. */
async function requireAdmin(request, env) {
  const token = env.ADMIN_TOKEN;
  if (typeof token !== 'string' || token.length < ADMIN_TOKEN_MIN_LENGTH) {
    throw new ApiError(503, 'admin_disabled', 'Admin access is not configured on this deployment.');
  }
  const header = request.headers.get('Authorization') || '';
  const m = /^Bearer[ ]+(\S+)\s*$/.exec(header);
  const presented = m ? m[1] : '';
  // Always run the comparison, even for an empty token, so timing does not reveal which case failed.
  const ok = await constantTimeEqual(presented, token);
  if (!ok || !m) throw new ApiError(401, 'unauthorized', 'Missing or wrong admin token.', null, { 'WWW-Authenticate': 'Bearer' });
}

/** The front of every admin route: the method, then the token, then storage. Returns the KV. */
async function openAdmin(request, env, allow) {
  if (!allow.split(', ').includes(request.method)) throw methodNotAllowed(allow);
  await requireAdmin(request, env);
  const kv = env.SUBMISSIONS;
  if (!kv) throw new ApiError(503, 'storage_unavailable', 'Submission storage is not configured.');
  return kv;
}

/** rest: [] for the collection, [id], or [id, 'rom' | 'cover']. */
async function handleAdminSubmissions(request, env, deps, rest) {
  let allow;
  if (rest.length === 0) allow = 'GET';
  else if (rest.length === 1) allow = 'GET, DELETE';
  else if (rest.length === 2 && (rest[1] === 'rom' || rest[1] === 'cover')) allow = 'GET';
  else throw notFound();
  const kv = await openAdmin(request, env, allow);

  if (rest.length === 0) return json(200, { submissions: await listSubmissions(kv) });

  const id = rest[0];
  if (!isValidId(id)) throw notFound(); // checked before any KV access

  if (rest.length === 2) {
    const kind = rest[1];
    const bytes = await kv.get(`${kind}:${id}`, { type: 'arrayBuffer' });
    if (bytes === null) throw notFound();
    return kind === 'rom'
      ? binaryResponse(bytes, 'application/octet-stream', `${id}.gbc`)
      : binaryResponse(bytes, 'image/png', null);
  }
  if (request.method === 'DELETE') {
    if (!(await deleteSubmission(kv, id))) throw notFound();
    return json(200, { deleted: true });
  }
  const text = await kv.get(`sub:${id}`);
  if (text === null) throw notFound();
  return jsonText(200, text);
}

/** rest: [] for the list (GET) and adding a ban (POST), or [sha256] to lift one (DELETE). */
async function handleAdminBans(request, env, deps, rest) {
  let allow;
  if (rest.length === 0) allow = 'GET, POST';
  else if (rest.length === 1) allow = 'DELETE';
  else throw notFound();
  const kv = await openAdmin(request, env, allow);

  if (rest.length === 1) {
    const sha = rest[0];
    if (!SHA256_PATTERN.test(sha) || (await kv.get(`ban:${sha}`)) === null) throw notFound();
    await kv.delete(`ban:${sha}`);
    return json(200, { deleted: true });
  }
  if (request.method === 'GET') return json(200, { bans: await listBans(kv) });

  const body = await readJsonObject(request, BAN_BODY_MAX, ['sha256', 'reason']);
  const sha = typeof body.sha256 === 'string' ? body.sha256.trim().toLowerCase() : '';
  if (!SHA256_PATTERN.test(sha)) throw badBody('sha256 must be the ROM\'s SHA-256: 64 hex characters.', 'sha256');
  const reason = cleanText(body, 'reason', 'Reason', { required: false, max: BAN_REASON_MAX });
  const ban = { at: new Date(deps.now()).toISOString() };
  if (reason !== undefined) ban.reason = reason;
  await kv.put(`ban:${sha}`, JSON.stringify(ban), { metadata: ban });
  return json(200, { banned: true });
}

/** rest: [] for the list, or [id] for one report (GET, DELETE). */
async function handleAdminReports(request, env, deps, rest) {
  let allow;
  if (rest.length === 0) allow = 'GET';
  else if (rest.length === 1) allow = 'GET, DELETE';
  else throw notFound();
  const kv = await openAdmin(request, env, allow);

  if (rest.length === 0) return json(200, { reports: await listReports(kv) });
  const id = rest[0];
  if (!isValidId(id)) throw notFound(); // checked before any KV access
  const text = await kv.get(`rep:${id}`);
  if (text === null) throw notFound();
  if (request.method === 'DELETE') {
    await kv.delete(`rep:${id}`);
    return json(200, { deleted: true });
  }
  return jsonText(200, text);
}

// ---------------------------------------------------------------------------------------------
// /api/stats, /api/plays, /api/likes
// ---------------------------------------------------------------------------------------------

/** The body of POST /api/plays and /api/likes: slug shape, voter shape, `liked` boolean. */
async function readStatsBody(request, fields) {
  const body = await readJsonObject(request, STATS_BODY_MAX, fields);
  bodySlug(body);
  if (!isValidVoter(body.voter)) throw badBody('voter must be exactly 32 lowercase hex characters.', 'voter');
  if (fields.includes('liked') && typeof body.liked !== 'boolean') throw badBody('liked must be true or false.', 'liked');
  return body;
}

/** Validation, slug lookup and rate limit: everything before a play or like is written. */
async function prepareStatsWrite(request, env, ctx, deps, fields, kind, limit) {
  const body = await readStatsBody(request, fields);
  const nowMs = deps.now();
  const slugs = await catalogSlugs(request, env, nowMs);
  if (!slugs.has(body.slug)) throw unknownGame();
  const db = env.DB;
  await ensureSchema(db);
  maybePrune(db, ctx, nowMs);
  const day = utcDay(nowMs);
  const key = await clientDayHash(request, day);
  const row = await db.prepare(SQL.rateGet).bind(day, key, kind).first();
  const used = row && typeof row.count === 'number' ? row.count : 0;
  if (used >= limit) {
    throw new ApiError(429, 'rate_limited', 'Too many requests from this connection today. Please try again tomorrow (UTC).');
  }
  return { body, db, day, key };
}

async function handlePlay(request, env, ctx, deps) {
  if (!env.DB) throw statsUnavailable();
  const { body, db, day, key } = await prepareStatsWrite(request, env, ctx, deps, ['slug', 'voter'], 'play', PLAYS_PER_DAY);
  const nonce = randomHex(16);
  // One transaction: the mark is insert-or-ignore, and the day total only moves when this
  // request's own mark (matched by its nonce) is the row that got inserted.
  const results = await db.batch([
    db.prepare(SQL.markInsert).bind(body.slug, body.voter, day, nonce),
    db.prepare(SQL.playBump).bind(body.slug, day, body.voter, nonce),
    db.prepare(SQL.rateBump).bind(day, key, 'play'),
  ]);
  const changes = results && results[1] && results[1].meta ? results[1].meta.changes : 0;
  return json(200, { counted: changes > 0 });
}

async function handleLike(request, env, ctx, deps) {
  if (!env.DB) throw statsUnavailable();
  const { body, db, day, key } = await prepareStatsWrite(request, env, ctx, deps, ['slug', 'voter', 'liked'], 'like', LIKE_CHANGES_PER_DAY);
  const results = await db.batch([
    db.prepare(body.liked ? SQL.likeAdd : SQL.likeRemove).bind(body.slug, body.voter),
    db.prepare(SQL.rateBump).bind(day, key, 'like'),
    db.prepare(SQL.likeCount).bind(body.slug), // read after the write, same transaction
  ]);
  const rows = results && results[2] && Array.isArray(results[2].results) ? results[2].results : [];
  const likes = rows.length && typeof rows[0].likes === 'number' ? rows[0].likes : 0;
  return json(200, { liked: body.liked, likes });
}

function defaultCache() {
  try {
    // Workers runtime only; browsers have `caches` but no `caches.default`.
    return typeof caches !== 'undefined' && caches && caches.default ? caches.default : null;
  } catch (_) {
    return null;
  }
}

async function handleStats(request, env, ctx, deps) {
  if (!env.DB) throw statsUnavailable();
  const cache = deps.cache === undefined ? defaultCache() : deps.cache;
  // One cache entry per location: the query string is ignored so it cannot be used to skip the cache.
  const keyUrl = new URL(request.url);
  keyUrl.search = '';
  keyUrl.hash = '';
  const cacheKey = new Request(keyUrl.toString(), { method: 'GET' });
  if (cache) {
    try {
      const hit = await cache.match(cacheKey);
      if (hit) return hit;
    } catch (err) {
      console.error('stats cache read failed', err);
    }
  }
  const res = json(200, await buildStats(env.DB, deps.now()), { 'Cache-Control': `public, max-age=${STATS_MAX_AGE}` });
  if (cache) {
    try {
      const put = Promise.resolve(cache.put(cacheKey, res.clone())).catch((err) => console.error('stats cache write failed', err));
      if (ctx && typeof ctx.waitUntil === 'function') ctx.waitUntil(put);
    } catch (err) {
      console.error('stats cache write failed', err);
    }
  }
  return res;
}

// ---------------------------------------------------------------------------------------------
// Static assets
// ---------------------------------------------------------------------------------------------

/** ROMs, covers and the emulator get a one-day Cache-Control; everything else passes untouched. */
async function serveAsset(request, env, pathname) {
  const res = await env.ASSETS.fetch(request);
  const longCache = pathname.startsWith('/vendor/') || pathname.startsWith('/games/');
  if (!longCache || !CACHEABLE_ASSET_STATUS.has(res.status)) return res;
  const out = new Response(res.body, res);
  out.headers.set('Cache-Control', ASSET_CACHE_CONTROL);
  return out;
}

// ---------------------------------------------------------------------------------------------
// Router
// ---------------------------------------------------------------------------------------------

const PUBLIC_ROUTES = {
  '/api/submissions': ['POST', handleSubmit],
  '/api/reports': ['POST', handleReport],
  '/api/stats': ['GET', handleStats],
  '/api/plays': ['POST', handlePlay],
  '/api/likes': ['POST', handleLike],
};
const ADMIN_PREFIX = '/api/admin/';
const ADMIN_ROUTES = {
  submissions: handleAdminSubmissions,
  bans: handleAdminBans,
  reports: handleAdminReports,
};

const ownRoute = (table, key) => (Object.prototype.hasOwnProperty.call(table, key) ? table[key] : null);

function dispatchApi(request, env, ctx, deps, path) {
  const route = ownRoute(PUBLIC_ROUTES, path);
  if (route) {
    if (request.method !== route[0]) throw methodNotAllowed(route[0]);
    return route[1](request, env, ctx, deps);
  }
  if (path.startsWith(ADMIN_PREFIX)) {
    const [name, ...rest] = path.slice(ADMIN_PREFIX.length).split('/');
    const handler = ownRoute(ADMIN_ROUTES, name);
    if (!handler || rest.some((s) => s === '')) throw notFound();
    return handler(request, env, deps, rest);
  }
  throw notFound();
}

/** ApiError -> its JSON response; anything else propagates to handle() as a 500. */
async function routeApi(request, env, ctx, deps, path) {
  try {
    return await dispatchApi(request, env, ctx, deps, path);
  } catch (err) {
    if (err instanceof ApiError) return err.toResponse();
    throw err;
  }
}

function isWorkerSourcePath(pathname) {
  let p = pathname;
  try { p = decodeURIComponent(pathname); } catch (_) { /* keep raw */ }
  p = p.toLowerCase().replace(/\/+$/, '');
  return p === '/_worker.js' || p.startsWith('/_worker.js/');
}

/**
 * The real entry point, with injectable dependencies for tests: the clock, outbound fetch, the
 * cache, and `wordLists` ({ blocked, flagged, commercial, allowed }), a test-only stand-in for the real
 * moderation lists so tests never need to spell out offensive words.
 */
export async function handle(request, env, ctx, deps = {}) {
  const d = {
    now: deps.now || (() => Date.now()),
    fetch: deps.fetch || ((...args) => fetch(...args)),
    cache: deps.cache, // undefined -> caches.default in the Workers runtime; null -> no cache
    words: deps.wordLists ? buildWordFilter(deps.wordLists) : WORD_FILTER,
  };
  let url;
  try {
    url = new URL(request.url);
  } catch (_) {
    return new ApiError(400, 'invalid_field', 'Bad request URL.').toResponse();
  }
  const path = url.pathname;

  if (isWorkerSourcePath(path)) {
    return new Response('Not found', {
      status: 404,
      headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' },
    });
  }
  if (!path.startsWith('/api/')) return serveAsset(request, env, path);

  try {
    return await routeApi(request, env, ctx, d, path);
  } catch (err) {
    console.error('Unhandled API error', request.method, path, err && err.stack ? err.stack : err);
    return new ApiError(500, 'internal', 'Something went wrong on our side. Please try again later.').toResponse();
  }
}

export default {
  async fetch(request, env, ctx) {
    return handle(request, env, ctx);
  },
};
