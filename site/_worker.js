/*
 * Brew Retro: the whole backend, as a Cloudflare Pages advanced-mode worker.
 *
 * Plain ES module, no imports, no build step. It must sit at the root of the deployed folder
 * (site/_worker.js -> /_worker.js in the zip). site/_routes.json sends only /api/*, the admin
 * pages, the game page and /_worker.js here; every other path is a static file Cloudflare
 * serves without running this code (site/_headers sets their caching). tools/localapi.py
 * mirrors the API for local development (tools/serve.py, with tools/pagemeta.py, the game page).
 *
 * Bindings and settings on the Pages project:
 *   SUBMISSIONS          KV namespace: the pending queue, ROM bans, reports and feedback. Missing -> 503
 *                        storage_unavailable.
 *   DB                   D1 database: play counts, likes, the request estimate and the email cap
 *                        (tables create themselves). Missing -> the stats routes answer 503
 *                        stats_unavailable, requests are not estimated and no email is sent.
 *   ADMIN_TOKEN          secret, at least 16 characters. Missing/short -> 503 admin_disabled.
 *   ADMIN_HOST           optional; the admin page's host name. When set, /admin/ and the sign-in
 *                        cookie work only there.
 *   DISCORD_WEBHOOK_URL  optional secret; each new submission, report and feedback is announced there.
 *   EMAIL_API_TOKEN      optional secret; with EMAIL_API_URL (https), ALERT_EMAIL_TO and
 *                        ALERT_EMAIL_FROM, the owner is emailed about submissions, reports,
 *                        feedback and the daily request limit.
 *   GITHUB_TOKEN         optional secret; with GITHUB_REPO (and GITHUB_BRANCH, default main) the
 *                        admin page can publish an approved game, or remove a live one, as one commit.
 *
 * Routes (all JSON, Cache-Control: no-store unless noted; errors are
 * { "error": { "code", "message", "field" } }). "admin" means the Bearer token or the
 * sign-in cookie:
 *   POST   /api/submissions                    multipart rom + cover + meta (+ honeypot website) -> 201 { id }
 *   POST   /api/reports                        { slug, reason, details?, contactEmail?, website } -> 201 { id }
 *   POST   /api/feedback                       { kinds?, details, contactEmail?, context?, website } -> 201 { id }
 *   GET    /api/admin/session                  admin: { signedIn: true, publishing, publishTarget }
 *   POST   /api/admin/session                  { token } -> sets the brew_admin cookie
 *   GET    /api/admin/overview                 admin: { pending, oldestPendingAt, reports, feedback, bans, usage, setup }
 *   DELETE /api/admin/session                  clears the cookie
 *   GET    /api/admin/submissions              admin: { submissions: [summary] }, oldest first
 *   POST   /api/admin/submissions              admin: POST /api/submissions without the daily limit
 *   GET    /api/admin/submissions/<id>         admin: the stored record
 *   GET    /api/admin/submissions/<id>/rom     admin: ROM bytes
 *   GET    /api/admin/submissions/<id>/cover   admin: cover PNG bytes
 *   POST   /api/admin/submissions/<id>/publish admin: { slug?, addedAt? } -> one commit on GITHUB_BRANCH; for a
 *                                              record that `updates` a live game, { updatedAt?, asNew? }: one
 *                                              commit that replaces that game's ROM, cover and entry
 *   DELETE /api/admin/submissions/<id>         admin: { deleted: true }
 *   DELETE /api/admin/games/<slug>             admin: { ban?, reason? } -> one commit on GITHUB_BRANCH that takes
 *                                              the game out; { removed: true, slug, title, commit, banned }
 *   GET    /api/admin/bans                    admin: { bans: [{ sha256, at, reason }] }
 *   POST   /api/admin/bans                     admin: { sha256, reason? } -> { banned: true }
 *   DELETE /api/admin/bans/<sha256>            admin: { deleted: true }
 *   GET    /api/admin/reports                  admin: { reports: [{ id, slug, reason, receivedAt }] }, oldest first
 *   GET    /api/admin/reports/<id>             admin: the stored report (includes the private contact email)
 *   DELETE /api/admin/reports/<id>             admin: { deleted: true }
 *   GET    /api/admin/feedback                 admin: { feedback: [the stored items] }, oldest first
 *   GET    /api/admin/feedback/<id>            admin: one stored item (includes the private contact email)
 *   DELETE /api/admin/feedback/<id>            admin: { deleted: true } (Done on the admin page)
 *   GET    /api/stats                          { games: { <slug>: { plays, plays7d, likes } }, generatedAt },
 *                                              Cache-Control: public, max-age=60
 *   POST   /api/plays                          { slug, voter } -> { counted }
 *   POST   /api/likes                          { slug, voter, liked } -> { liked, likes }
 *   anything else under /api/                  404 not_found; a wrong method is 405 method_not_allowed
 *   /admin/...                                 the admin page from env.ASSETS; the site's 404 off ADMIN_HOST
 *   GET    /game.html?g=<slug>, /game?g=<slug>  game.html from env.ASSETS with that game's title, description,
 *                                              link-preview tags and schema.org data in its <head>;
 *                                              Cache-Control: public, max-age=300
 *   everything else                            env.ASSETS, untouched (should this worker be asked)
 *
 * With DB bound, about 1 in 20 invocations adds 20 to today's request estimate (the admin page's
 * meter); with email set up too, the owner is emailed when it crosses 50%, 80% and 100% of the
 * free plan's daily limit.
 *
 * A few pure helpers are exported by name for the browser tests in tests/worker/.
 */

// ---------------------------------------------------------------------------------------------
// Limits and patterns. The upload rules must match tools/rules.py, tools/submission.py and
// site/assets/js/romcheck.js + upload.js; the tag list and slug rule also site/assets/js/catalog.js.
// ---------------------------------------------------------------------------------------------

const MAX_BODY_BYTES = 5 * 1024 * 1024; // 5 MiB: a 4 MiB ROM, the cover and the details
const ROM_MIN_BYTES = 32768;
const ROM_MAX_BYTES = 4194304; // 4 MiB
const COVER_MAX_BYTES = 200 * 1024; // "200 KB"
const COVER_WIDTH = 160;
const COVER_HEIGHT = 144;
// The optional "How to play" line (`controls`). Also tools/rules.py CONTROLS_MAX and
// site/assets/js/contract.js FIELD_LIMITS.
const CONTROLS_MAX = 160;
const RATE_LIMIT_PER_DAY = 10;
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
// Feedback about the site itself (not one game: that is a report). Must match tools/rules.py and
// site/assets/js/contract.js. The body cap leaves room for 2,000 characters of any script.
const FEEDBACK_BODY_MAX = 8192;
const FEEDBACK_KINDS = Object.freeze(['bug', 'feature', 'game', 'other']);
const FEEDBACK_DETAILS_MAX = 2000;
const FEEDBACK_PAGE_MAX = 300;
const FEEDBACK_AGENT_MAX = 400;
const FEEDBACK_PER_DAY = 5;
const FEEDBACK_OPEN_MAX = 100;

// Admin sign-in. The cookie is `<expiry ms>.<hex HMAC-SHA256(ADMIN_TOKEN, SESSION_LABEL:expiry)>`,
// so rotating the token signs every session out. Must match tools/rules.py.
export const SESSION_COOKIE = 'brew_admin';
export const SESSION_LABEL = 'brew-retro admin session v1';
export const SESSION_MAX_AGE_S = 7 * 24 * 60 * 60;
const SESSION_BODY_MAX = 1024;
const SESSION_VALUE = /^(\d{1,16})\.([0-9a-f]{64})$/;
const SAFE_METHODS = new Set(['GET', 'HEAD']);
const LOCAL_HOSTNAMES = new Set(['localhost', '127.0.0.1', '[::1]']);

// Usage alerts: the free plan's daily function requests (reset at 00:00 UTC), estimated from a
// 1-in-USAGE_SAMPLE sample, and the share of it at which the owner is emailed.
export const DAILY_REQUEST_LIMIT = 100000;
export const USAGE_SAMPLE = 20;
export const USAGE_THRESHOLDS = Object.freeze([50, 80, 100]);
// At most this many submission, report and feedback emails per UTC day; usage alerts (at most one per
// threshold) have their own slots on top, so a flood of submissions cannot hide them.
export const EMAIL_DAILY_CAP = 30;

// Publishing: the repository layout the commit writes into (site/ at the repository root) and
// the request body. Must match tools/localapi.py.
const PUBLISH_BODY_MAX = 1024;
const SITE_DIR_IN_REPO = 'site';
const GITHUB_API = 'https://api.github.com';
const GITHUB_REPO_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const GITHUB_BRANCH_PATTERN = /^[A-Za-z0-9_-][A-Za-z0-9_.-]*(\/[A-Za-z0-9_-][A-Za-z0-9_.-]*)*$/;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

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
  'CREATE TABLE IF NOT EXISTS usage_days (day TEXT NOT NULL PRIMARY KEY, requests INTEGER NOT NULL DEFAULT 0, alerted INTEGER NOT NULL DEFAULT 0, emails INTEGER NOT NULL DEFAULT 0)',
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
  // ?1 day, ?2 sampled requests to add: the new estimate and the highest threshold already emailed
  usageAdd: 'INSERT INTO usage_days (day, requests) VALUES (?1, ?2) ON CONFLICT (day) DO UPDATE SET requests = requests + ?2 RETURNING requests, alerted',
  // ?1 day, ?2 threshold percent: changes only for the one request that raises it
  usageAlert: 'UPDATE usage_days SET alerted = ?2 WHERE day = ?1 AND alerted < ?2',
  // ?1 day, ?2 emails allowed today: changes (and counts the email) only while under the cap
  emailCount: 'INSERT INTO usage_days (day, emails) VALUES (?1, 1) ON CONFLICT (day) DO UPDATE SET emails = emails + 1 WHERE emails < ?2',
  // ?1 day: today's estimate so far (no row yet means none sampled)
  usageGet: 'SELECT requests FROM usage_days WHERE day = ?1',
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
const unauthorized = (message = 'Missing or wrong admin token.') => new ApiError(401, 'unauthorized', message, null, { 'WWW-Authenticate': 'Bearer' });
const badOrigin = () => new ApiError(403, 'bad_origin', 'This request must come from the admin page itself.');
const publishFailed = (message) => new ApiError(502, 'publish_failed', message);
const badSlug = () => badBody(`The URL name must be lowercase letters, digits and single hyphens, at most ${SLUG_MAX} characters.`, 'slug');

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

async function hmacSha256Hex(key, message) {
  const enc = new TextEncoder();
  const k = await crypto.subtle.importKey('raw', enc.encode(key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return toHex(await crypto.subtle.sign('HMAC', k, enc.encode(message)));
}

const HTML_ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

function escapeHtml(text) {
  return String(text).replace(/[&<>"']/g, (c) => HTML_ESCAPES[c]);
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
    return { ok: false, rule: 'size', message: `The ROM must be a power-of-two size from 32 KiB to 4 MiB; this file is ${size} bytes.` };
  }
  const sizeCode = bytes[0x148];
  if (sizeCode > 7 || (ROM_MIN_BYTES << sizeCode) !== size) {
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
  // A new version of a live game: its URL name. Only the shape is checked here; handleSubmit
  // checks that the game is in the live catalog, and publishing checks it again.
  const updates = meta.updates;
  if (updates !== undefined && updates !== null && updates !== '') {
    if (!isValidSlug(updates)) throw fieldError('updates', 'Pick the game this is a new version of from the list.');
    out.updates = updates;
  }
  out.title = cleanText(meta, 'title', 'Title', { required: true, max: 60, visible: true });
  flags.push(...screenText(out.title, 'title', reworded('title'), words, { commercial: true }));
  out.description = cleanText(meta, 'description', 'Description', { required: true, max: 280, multiline: true, visible: true });
  flags.push(...screenText(out.description, 'description', reworded('description'), words, { contact: true }));
  // One plain line on the buttons, shown under the player: the description's rules, on one line.
  const controls = cleanText(meta, 'controls', 'How to play', { required: false, max: CONTROLS_MAX, visible: true });
  if (controls !== undefined) {
    out.controls = controls;
    flags.push(...screenText(controls, 'controls', reworded('how-to-play line'), words, { contact: true }));
  }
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
  const record = { id, receivedAt };
  if (meta.updates) record.updates = meta.updates;
  record.title = meta.title;
  record.description = meta.description;
  if (meta.controls) record.controls = meta.controls;
  record.creator = meta.creatorUrl ? { name: meta.creatorName, url: meta.creatorUrl } : { name: meta.creatorName };
  record.tags = meta.tags;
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
  const update = record.updates ? `, an update of ${record.updates}` : '';
  return {
    content: `New Brew Retro submission: ${record.title} by ${record.creator.name} (${kb} KB${update}), id ${record.id}`,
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

/** Feedback topics in words, as the feedback form shows them. */
const FEEDBACK_KIND_WORDS = Object.freeze({ bug: 'Bug', feature: 'Feature request', game: "Game won't run", other: 'Something else' });
const kindWords = (kinds) => (kinds.length ? kinds.map((k) => FEEDBACK_KIND_WORDS[k]).join(', ') : 'no topic picked');

/** The Discord webhook payload for new feedback. Never includes the details or the email. */
export function discordFeedbackMessage(item) {
  return {
    content: `New Brew Retro feedback (${kindWords(item.kinds)}), id ${item.id}`,
    allowed_mentions: { parse: [] },
  };
}

// Owner emails: { subject, text, html }. Submitted text is escaped in the HTML and kept to one
// line in the subject; contact emails, report details and feedback text are never included.

const oneLine = (s) => String(s).replace(/\s+/g, ' ').trim();

/** An email from paragraphs (strings) and lists (arrays of strings), as plain text and HTML. */
function composeEmail(subject, blocks) {
  const text = blocks.map((b) => (Array.isArray(b) ? b.map((i) => `- ${i}`).join('\n') : b)).join('\n\n');
  const html = blocks.map((b) => (Array.isArray(b)
    ? `<ul>${b.map((i) => `<li>${escapeHtml(i)}</li>`).join('')}</ul>`
    : `<p>${escapeHtml(b).replace(/\n/g, '<br>')}</p>`)).join('\n');
  return { subject: oneLine(subject).slice(0, 200), text: `${text}\n`, html };
}

export function submissionEmail(record, adminUrl) {
  const flags = record.flags || [];
  return composeEmail(`New ${record.updates ? 'update' : 'submission'}: ${record.title} by ${record.creator.name}`, [
    record.updates
      ? `A new version of a live game (${record.updates}) is waiting for review on Brew Retro.`
      : 'A new game is waiting for review on Brew Retro.',
    [`Title: ${record.title}`, `Creator: ${record.creator.name}`, `ROM: ${Math.round(record.rom.sizeBytes / 1024)} KB`,
      `Flags: ${flags.length ? flags.length : 'none'}`],
    ...(flags.length ? [flags.map((f) => `${f.type} in ${f.field}: ${f.note}`)] : []),
    `Review it: ${adminUrl}#submission/${record.id}`,
  ]);
}

export function reportEmail(report, adminUrl) {
  return composeEmail(`New report: ${report.slug} (${report.reason})`, [
    'Someone reported a game on Brew Retro.',
    [`Game: ${report.slug}`, `Reason: ${report.reason}`],
    `Read it: ${adminUrl}#reports/${report.id}`,
  ]);
}

export function feedbackEmail(item, adminUrl) {
  return composeEmail(`New feedback: ${kindWords(item.kinds)}`, [
    'Someone sent feedback about the Brew Retro site.',
    [`About: ${kindWords(item.kinds)}`],
    `Read it: ${adminUrl}#feedback`,
  ]);
}

/** The alert for crossing `threshold` percent of the daily limit, with `estimate` requests counted. */
export function usageEmail(threshold, estimate, nowMs) {
  const n = (x) => x.toLocaleString('en-US');
  const resetMs = (Math.floor(nowMs / DAY_MS) + 1) * DAY_MS; // the next 00:00 UTC
  const hours = Math.max(1, Math.ceil((resetMs - nowMs) / 3600000));
  const full = threshold >= 100;
  return composeEmail(full
    ? 'Brew Retro has used its free requests for today'
    : `Brew Retro has used ${threshold}% of today's free requests`, [
    `Brew Retro has used about ${n(estimate)} of the ${n(DAILY_REQUEST_LIMIT)} requests a day that Cloudflare's free plan allows (an estimate, counted 1 in ${USAGE_SAMPLE}).`,
    full
      ? 'At the limit, Cloudflare stops running the site\'s server code until the daily reset. That means:'
      : 'If it reaches 100%, Cloudflare stops running the site\'s server code until the daily reset. That would mean:',
    [
      'Stops working: play counts, likes, uploads, reports, feedback and the admin page.',
      'Keeps working: every page of the site, and the games themselves still load and play.',
      `It resets at 00:00 UTC, in about ${hours} hour${hours === 1 ? '' : 's'}.`,
    ],
    'Upgrading the Cloudflare account to the Workers Paid plan removes this daily limit.',
  ]);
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

/**
 * Whether the live catalog lists `slug` (an update must name a live game). Fails open, as the
 * duplicate check does: publishing reads the catalog from the branch and refuses a game that is gone.
 */
async function catalogHasSlug(request, env, slug) {
  if (!env.ASSETS || typeof env.ASSETS.fetch !== 'function') return true;
  try {
    return (await fetchCatalogGames(request, env)).some((g) => g && g.slug === slug);
  } catch (err) {
    console.error('games.json read failed', err);
    return true;
  }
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
// fb:<id> is one piece of feedback about the site (its topics and time in the metadata), with
// its own counter rlf:<day>:<client hash>.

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
    updates: m.updates ?? null,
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

/**
 * Every piece of feedback in full, oldest first: the admin page shows them all on one page, so
 * this reads each item (at most FEEDBACK_OPEN_MAX) in this one request instead of the page asking
 * for each. One that was deleted since the list (or cannot be read) is left out.
 */
async function listFeedback(kv) {
  const items = await Promise.all((await listKeys(kv, 'fb:')).map(async ([id]) => {
    try {
      const item = JSON.parse(await kv.get(`fb:${id}`));
      return item !== null && typeof item === 'object' ? item : null;
    } catch (_) {
      return null;
    }
  }));
  return oldestFirst(items.filter((item) => item !== null), 'receivedAt', 'id');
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
// JSON request bodies (reports, feedback, bans, plays, likes)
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

/** The `website` honeypot of a public form: anything but absent, null or blank text means a bot. */
function honeypotFilled(body) {
  const honey = body.website;
  return honey !== undefined && honey !== null && (typeof honey !== 'string' || honey.trim() !== '');
}

/** The optional `contactEmail` of a report or feedback, as for submissions; undefined when empty. */
function optionalEmail(body) {
  const email = cleanText(body, 'contactEmail', 'Contact email', { required: false, max: 120 });
  if (email !== undefined && !EMAIL_SHAPE.test(email)) throw fieldError('contactEmail', 'Contact email does not look like an email address.');
  return email;
}

/** The `slug` of a JSON body: required text of the slug shape (else 404 unknown_game). */
function bodySlug(body) {
  if (!('slug' in body)) throw badBody('slug is required.', 'slug');
  if (typeof body.slug !== 'string') throw badBody('slug must be text.', 'slug');
  if (!isValidSlug(body.slug)) throw unknownGame();
  return body.slug;
}

// ---------------------------------------------------------------------------------------------
// Telling the owner: Discord and email, and the daily request estimate behind usage alerts
// ---------------------------------------------------------------------------------------------

/** The email settings when all four are present and the endpoint is https, else null (email off). */
function emailConfig(env) {
  const { EMAIL_API_TOKEN: token, EMAIL_API_URL: url, ALERT_EMAIL_TO: to, ALERT_EMAIL_FROM: from } = env;
  if (![token, url, to, from].every((v) => typeof v === 'string' && v.trim() !== '')) return null;
  try {
    if (new URL(url).protocol !== 'https:') return null;
  } catch (_) {
    return null;
  }
  return { token, url, to: to.trim(), from: from.trim() };
}

/** Where emails link to: the admin page on ADMIN_HOST, or on this deployment. */
function adminPageUrl(env, request) {
  const host = adminHost(env);
  return host ? `https://${host}/admin/` : new URL('/admin/', request.url).href;
}

/**
 * What the owner is told about an event, per channel: { discord?, email?, alert? }. Submissions,
 * reports and feedback go to Discord and email; usage alerts (`alert`: they use the reserved email
 * slots) to email only.
 */
export function ownerMessages(event, adminUrl) {
  if (event.type === 'submission') {
    return { discord: discordMessage(event.record), email: submissionEmail(event.record, adminUrl) };
  }
  if (event.type === 'report') {
    return { discord: discordReportMessage(event.report), email: reportEmail(event.report, adminUrl) };
  }
  if (event.type === 'feedback') {
    return { discord: discordFeedbackMessage(event.feedback), email: feedbackEmail(event.feedback, adminUrl) };
  }
  return { email: usageEmail(event.threshold, event.estimate, event.nowMs), alert: true };
}

async function postDiscord(env, deps, message) {
  const res = await deps.fetch(env.DISCORD_WEBHOOK_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(message),
  });
  if (!res.ok) console.error('Discord webhook returned', res.status);
}

/** Sends one email unless today's cap is reached; the cap is counted in D1, so no DB means no email. */
async function sendOwnerEmail(env, deps, config, email, alert) {
  const db = env.DB;
  if (!db) {
    console.error('Owner email not sent: the DB binding (which keeps the daily email cap) is missing');
    return;
  }
  await ensureSchema(db);
  const cap = EMAIL_DAILY_CAP + (alert ? USAGE_THRESHOLDS.length : 0);
  const counted = await db.prepare(SQL.emailCount).bind(utcDay(deps.now()), cap).run();
  if (!counted.meta || counted.meta.changes !== 1) {
    console.error(`Owner email not sent: today's cap of ${cap} emails is reached`);
    return;
  }
  const res = await deps.fetch(config.url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${config.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ from: config.from, to: config.to, ...email }),
  });
  if (!res.ok) console.error('The email API returned', res.status);
}

/**
 * The one place that decides what reaches the owner. Sends in ctx.waitUntil and logs failures,
 * so a notification never delays or fails the request that caused it.
 */
function notifyOwner(request, env, ctx, deps, event) {
  if (!ctx || typeof ctx.waitUntil !== 'function') return;
  const messages = ownerMessages(event, adminPageUrl(env, request));
  const hook = env.DISCORD_WEBHOOK_URL;
  if (messages.discord && typeof hook === 'string' && hook !== '') {
    ctx.waitUntil(postDiscord(env, deps, messages.discord).catch((err) => console.error('Discord webhook failed', err)));
  }
  const config = emailConfig(env);
  if (messages.email && config) {
    ctx.waitUntil(sendOwnerEmail(env, deps, config, messages.email, messages.alert === true)
      .catch((err) => console.error('Owner email failed', err)));
  }
}

/** The highest threshold that `requests` reaches and that was not emailed yet, or null. */
export function crossedThreshold(requests, alerted) {
  let hit = null;
  for (const t of USAGE_THRESHOLDS) if (t > alerted && requests >= (DAILY_REQUEST_LIMIT * t) / 100) hit = t;
  return hit;
}

async function recordUsage(request, env, ctx, deps) {
  const db = env.DB;
  const nowMs = deps.now();
  const day = utcDay(nowMs);
  await ensureSchema(db);
  const row = await db.prepare(SQL.usageAdd).bind(day, USAGE_SAMPLE).first();
  // Without email nothing is marked as alerted, so alerts still work if email is set up later today.
  if (!emailConfig(env)) return;
  const threshold = row ? crossedThreshold(Number(row.requests), Number(row.alerted)) : null;
  if (threshold === null) return;
  // Conditional update: of several requests crossing at once, only one sees a change and emails.
  const raised = await db.prepare(SQL.usageAlert).bind(day, threshold).run();
  if (!raised.meta || raised.meta.changes !== 1) return;
  notifyOwner(request, env, ctx, deps, { type: 'usage', threshold, estimate: Number(row.requests), nowMs });
}

/**
 * Counts this invocation towards today's estimate: one in USAGE_SAMPLE adds USAGE_SAMPLE, so
 * the cost is one D1 write per 20 requests. Runs whenever DB is bound, so the admin page's meter
 * works without email; only the alerts need email.
 */
function sampleUsage(request, env, ctx, deps) {
  if (!env.DB || !ctx || typeof ctx.waitUntil !== 'function') return;
  if (deps.random() >= 1 / USAGE_SAMPLE) return;
  ctx.waitUntil(recordUsage(request, env, ctx, deps).catch((err) => console.error('usage count failed', err)));
}

// ---------------------------------------------------------------------------------------------
// POST /api/submissions
// ---------------------------------------------------------------------------------------------

// `admin: true` is POST /api/admin/submissions, the same upload from a signed-in admin: it skips
// the daily limit and is not counted towards it. Every other check, the queue cap included, holds.
async function handleSubmit(request, env, ctx, deps, { admin = false } = {}) {
  // 1. Size guard before touching the body.
  const lenHeader = request.headers.get('Content-Length');
  const len = lenHeader !== null && /^\d+$/.test(lenHeader.trim()) ? Number(lenHeader.trim()) : NaN;
  if (!Number.isFinite(len) || len > MAX_BODY_BYTES) {
    throw new ApiError(413, 'too_large', 'The upload is too large or its size is unknown. The limit is 5 MiB in total.');
  }

  const kv = env.SUBMISSIONS;
  if (!kv) throw new ApiError(503, 'storage_unavailable', 'Submissions are not available right now. Please try again later.');

  // 2. Rate limit (checked here, counted only after a successful store).
  const nowMs = deps.now();
  const counter = admin ? null : await readDailyCount(kv, request, 'rl', nowMs);
  if (counter && counter.used >= RATE_LIMIT_PER_DAY) {
    throw new ApiError(429, 'rate_limited', `You have reached today's limit of ${RATE_LIMIT_PER_DAY} submissions. Please try again tomorrow (UTC).`);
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
  if (meta.updates !== undefined && !(await catalogHasSlug(request, env, meta.updates))) {
    throw fieldError('updates', 'That game is not in the library any more. Pick another, or send this as a new game.');
  }

  // 5. ROM: the header, the header title's wording, the ban list. Then the cover.
  const romPart = form.get('rom');
  if (!isFile(romPart)) throw new ApiError(400, 'invalid_rom', 'Attach the ROM as a .gbc file.', 'rom');
  if (romPart.size > ROM_MAX_BYTES || romPart.size < ROM_MIN_BYTES) {
    throw new ApiError(400, 'invalid_rom', `The ROM must be a power-of-two size from 32 KiB to 4 MiB; this file is ${romPart.size} bytes.`, 'rom');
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
  if (record.updates) summary.updates = record.updates; // the queue marks updates

  await kv.put(`rom:${id}`, romBuf);
  await kv.put(`cover:${id}`, coverBuf);
  await kv.put(`sha:${sha}`, id);
  await kv.put(`sub:${id}`, JSON.stringify(record), { metadata: summary });
  if (counter) await bumpDailyCount(kv, counter);
  notifyOwner(request, env, ctx, deps, { type: 'submission', record });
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
  if (honeypotFilled(body)) return json(201, { id: generateId(nowMs) });

  // 4. Fields. The word lists do not apply: a report may need to quote what it is about.
  const slug = bodySlug(body);
  if (!REPORT_REASONS.includes(body.reason)) {
    throw badBody('Pick a reason: broken, not_original, offensive or other.', 'reason');
  }
  const details = cleanText(body, 'details', 'Details', { required: false, max: REPORT_DETAILS_MAX, multiline: true, visible: true }) || '';
  if (body.reason !== 'broken' && details.length < REPORT_DETAILS_MIN) {
    throw fieldError('details', 'Please describe the problem in at least 10 characters.');
  }
  const email = optionalEmail(body);
  if (!(await catalogSlugs(request, env, nowMs)).has(slug)) throw unknownGame();

  // 5. Open-report cap.
  if ((await countKeys(kv, 'rep:', REPORTS_OPEN_MAX)) >= REPORTS_OPEN_MAX) {
    throw new ApiError(503, 'queue_full', 'Too many reports are waiting right now. Please try again in a few days.');
  }

  // 6. Store, count, tell the owner.
  const id = generateId(nowMs);
  const receivedAt = new Date(nowMs).toISOString();
  const report = { id, receivedAt, slug, reason: body.reason, details };
  if (email !== undefined) report.contactEmail = email;
  await kv.put(`rep:${id}`, JSON.stringify(report), { metadata: { slug, reason: report.reason, receivedAt } });
  await bumpDailyCount(kv, counter);
  notifyOwner(request, env, ctx, deps, { type: 'report', report });
  return json(201, { id });
}

// ---------------------------------------------------------------------------------------------
// POST /api/feedback: a bug, an idea or anything else about the site itself
// ---------------------------------------------------------------------------------------------

const FEEDBACK_FIELDS = Object.freeze(['kinds', 'details', 'contactEmail', 'context', 'website']);
const CONTEXT_FIELDS = Object.freeze(['page', 'userAgent', 'viewport', 'standalone']);
// The page's path and query as the browser sends it (percent-encoded, so printable ASCII), never a #hash.
const PAGE_PATTERN = /^\/[\x21-\x22\x24-\x7E]*$/;
const VIEWPORT_PATTERN = /^[0-9]{1,5}x[0-9]{1,5}$/;

/** The optional `kinds`: values from FEEDBACK_KINDS, each once, in that order ([] when absent). */
function feedbackKinds(body) {
  const raw = body.kinds;
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw) || raw.length > FEEDBACK_KINDS.length || !raw.every((k) => FEEDBACK_KINDS.includes(k))) {
    throw fieldError('kinds', `kinds must be a list of at most ${FEEDBACK_KINDS.length} of: ${FEEDBACK_KINDS.join(', ')}.`);
  }
  return FEEDBACK_KINDS.filter((k) => raw.includes(k));
}

/**
 * The optional `context` the visitor agreed to send: { page?, userAgent?, viewport?, standalone? },
 * nothing else. Every problem is reported on the field `context`, which the visitor can only
 * leave out (the form fills it in).
 */
function feedbackContext(body) {
  const raw = body.context;
  if (raw === undefined || raw === null) return undefined;
  const bad = (message) => fieldError('context', message);
  if (typeof raw !== 'object' || Array.isArray(raw)) throw bad('context must be an object.');
  for (const key of Object.keys(raw)) {
    if (!CONTEXT_FIELDS.includes(key)) throw bad(`Unknown field "context.${key.slice(0, 40)}".`);
  }
  const out = {};
  if (raw.page !== undefined) {
    if (typeof raw.page !== 'string' || raw.page.length > FEEDBACK_PAGE_MAX || !PAGE_PATTERN.test(raw.page)) {
      throw bad(`context.page must be the page's path and query (no #), at most ${FEEDBACK_PAGE_MAX} characters.`);
    }
    out.page = raw.page;
  }
  if (raw.userAgent !== undefined) {
    let agent;
    try {
      agent = cleanText(raw, 'userAgent', 'context.userAgent', { required: false, max: FEEDBACK_AGENT_MAX, visible: true });
    } catch (err) {
      throw bad(err.message);
    }
    if (agent !== undefined) out.userAgent = agent;
  }
  if (raw.viewport !== undefined) {
    if (typeof raw.viewport !== 'string' || !VIEWPORT_PATTERN.test(raw.viewport)) throw bad('context.viewport must look like 390x844.');
    out.viewport = raw.viewport;
  }
  if (raw.standalone !== undefined) {
    if (typeof raw.standalone !== 'boolean') throw bad('context.standalone must be true or false.');
    out.standalone = raw.standalone;
  }
  return Object.keys(out).length ? out : undefined;
}

async function handleFeedback(request, env, ctx, deps) {
  // 1. At most 8 KB of JSON with only the known fields.
  const body = await readJsonObject(request, FEEDBACK_BODY_MAX, FEEDBACK_FIELDS);
  const kv = env.SUBMISSIONS;
  if (!kv) throw new ApiError(503, 'storage_unavailable', 'Feedback is not available right now. Please try again later.');

  // 2. Rate limit, as for reports (checked here, counted only when feedback is stored). The
  // counter is one more KV write per stored item, but it keeps a refusal down to one KV read.
  const nowMs = deps.now();
  const counter = await readDailyCount(kv, request, 'rlf', nowMs);
  if (counter.used >= FEEDBACK_PER_DAY) {
    throw new ApiError(429, 'rate_limited', `You have reached today's limit of ${FEEDBACK_PER_DAY} messages. Please try again tomorrow (UTC).`);
  }

  // 3. Honeypot: look successful, store nothing, count nothing.
  if (honeypotFilled(body)) return json(201, { id: generateId(nowMs) });

  // 4. Fields, with the same text rules as reports: the invisible-character rule, not the word
  // lists (feedback may need to quote what it is about).
  const kinds = feedbackKinds(body);
  const details = cleanText(body, 'details', 'Details', { required: true, max: FEEDBACK_DETAILS_MAX, multiline: true, visible: true });
  const email = optionalEmail(body);
  const context = feedbackContext(body);

  // 5. Waiting-feedback cap.
  if ((await countKeys(kv, 'fb:', FEEDBACK_OPEN_MAX)) >= FEEDBACK_OPEN_MAX) {
    throw new ApiError(503, 'queue_full', 'Too much feedback is waiting right now. Please try again in a few days.');
  }

  // 6. Store, count, tell the owner (never the details or the email).
  const id = generateId(nowMs);
  const receivedAt = new Date(nowMs).toISOString();
  const item = { id, receivedAt, kinds, details };
  if (email !== undefined) item.contactEmail = email;
  if (context !== undefined) item.context = context;
  await kv.put(`fb:${id}`, JSON.stringify(item), { metadata: { kinds, receivedAt } });
  await bumpDailyCount(kv, counter);
  notifyOwner(request, env, ctx, deps, { type: 'feedback', feedback: item });
  return json(201, { id });
}

// ---------------------------------------------------------------------------------------------
// /api/admin/submissions, /api/admin/bans, /api/admin/reports, /api/admin/feedback
// (/api/admin/games: further down)
// ---------------------------------------------------------------------------------------------

// The admin host: when ADMIN_HOST is set, the admin page and the sign-in cookie exist only there
// (the Bearer token, as review.py sends it, works on any host).

function adminHost(env) {
  const host = env.ADMIN_HOST;
  return typeof host === 'string' && host.trim() !== '' ? host.trim().toLowerCase() : null;
}

function onAdminHost(env, url) {
  const host = adminHost(env);
  return host === null || url.hostname === host;
}

/** The ADMIN_TOKEN secret; 503 admin_disabled when it is missing or too short. */
function adminToken(env) {
  const token = env.ADMIN_TOKEN;
  if (typeof token !== 'string' || token.length < ADMIN_TOKEN_MIN_LENGTH) {
    throw new ApiError(503, 'admin_disabled', 'Admin access is not configured on this deployment.');
  }
  return token;
}

/** A sign-in cookie value that expires at `expiryMs`. */
export async function sessionValue(token, expiryMs) {
  return `${expiryMs}.${await hmacSha256Hex(token, `${SESSION_LABEL}:${expiryMs}`)}`;
}

/** True for a cookie value signed with `token` that has not expired (and is not from the future). */
export async function isValidSession(value, token, nowMs) {
  const m = SESSION_VALUE.exec(value || '');
  if (!m) return false;
  const expiry = Number(m[1]);
  if (expiry <= nowMs || expiry > nowMs + SESSION_MAX_AGE_S * 1000) return false;
  return constantTimeEqual(m[2], await hmacSha256Hex(token, `${SESSION_LABEL}:${expiry}`));
}

function readCookie(request, name) {
  for (const part of (request.headers.get('Cookie') || '').split(';')) {
    const eq = part.indexOf('=');
    if (eq !== -1 && part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return null;
}

/** Set-Cookie for the session (or, with value '' and maxAge 0, its removal). */
function sessionCookie(url, value, maxAge) {
  // Browsers refuse Secure cookies over plain http, which is only ever local development.
  const secure = url.protocol === 'http:' && LOCAL_HOSTNAMES.has(url.hostname) ? '' : '; Secure';
  return `${SESSION_COOKIE}=${value}; Path=/api/admin; Max-Age=${maxAge}; HttpOnly${secure}; SameSite=Strict`;
}

/**
 * Throws unless the request carries the admin token as a Bearer header, or a valid sign-in
 * cookie on the admin host. A cookie alone may change things only from the page's own origin.
 */
async function requireAdmin(request, env, deps) {
  const token = adminToken(env);
  const header = request.headers.get('Authorization');
  if (header !== null) {
    const m = /^Bearer[ ]+(\S+)\s*$/.exec(header);
    // Always run the comparison, even for an empty token, so timing does not reveal which case failed.
    const ok = await constantTimeEqual(m ? m[1] : '', token);
    if (!ok || !m) throw unauthorized();
    return;
  }
  const url = new URL(request.url);
  const cookie = onAdminHost(env, url) ? readCookie(request, SESSION_COOKIE) : null;
  if (cookie === null || !(await isValidSession(cookie, token, deps.now()))) throw unauthorized();
  if (!SAFE_METHODS.has(request.method) && request.headers.get('Origin') !== url.origin) throw badOrigin();
}

/** The front of every admin route: the method, then the token, then storage. Returns the KV. */
async function openAdmin(request, env, deps, allow) {
  if (!allow.split(', ').includes(request.method)) throw methodNotAllowed(allow);
  await requireAdmin(request, env, deps);
  const kv = env.SUBMISSIONS;
  if (!kv) throw new ApiError(503, 'storage_unavailable', 'Submission storage is not configured.');
  return kv;
}

/** GET: am I signed in (and how do I publish)? POST { token }: sign in. DELETE: sign out. */
async function handleAdminSession(request, env, deps, rest) {
  if (rest.length !== 0) throw notFound();
  const allow = 'GET, POST, DELETE';
  if (!allow.split(', ').includes(request.method)) throw methodNotAllowed(allow);
  const token = adminToken(env);
  const url = new URL(request.url);
  if (!onAdminHost(env, url)) throw notFound();
  const { publishing, publishTarget } = setupOf(env);
  const signedIn = { signedIn: true, publishing, publishTarget };
  if (request.method === 'GET') {
    await requireAdmin(request, env, deps);
    return json(200, signedIn);
  }
  if (request.headers.get('Origin') !== url.origin) throw badOrigin();
  if (request.method === 'DELETE') {
    return json(200, { signedIn: false }, { 'Set-Cookie': sessionCookie(url, '', 0) });
  }
  const body = await readJsonObject(request, SESSION_BODY_MAX, ['token']);
  // Compared even when it is not text, so every wrong answer takes the same path.
  if (!(await constantTimeEqual(typeof body.token === 'string' ? body.token : '', token))) {
    throw unauthorized('That is not the admin token.');
  }
  const value = await sessionValue(token, deps.now() + SESSION_MAX_AGE_S * 1000);
  return json(200, signedIn, { 'Set-Cookie': sessionCookie(url, value, SESSION_MAX_AGE_S) });
}

/**
 * What is switched on, without any secret value. `publishTarget` says where Approve & publish
 * writes ('github', or null when it is off), so the page words its buttons from it; the local API
 * answers 'site-folder'.
 */
function setupOf(env) {
  const publishing = publishConfig(env) !== null;
  return { publishing, publishTarget: publishing ? 'github' : null, email: emailConfig(env) !== null };
}

/** Today's request estimate for the meter; `estimate` is null when it is not sampled or D1 fails. */
async function usageToday(env, nowMs) {
  const usage = { day: utcDay(nowMs), estimate: null, limit: DAILY_REQUEST_LIMIT, sampled: Boolean(env.DB) };
  if (!env.DB) return usage;
  try {
    await ensureSchema(env.DB);
    const requests = await env.DB.prepare(SQL.usageGet).bind(usage.day).first('requests');
    usage.estimate = requests === null ? 0 : Number(requests);
  } catch (err) {
    console.error('usage read failed', err);
  }
  return usage;
}

/**
 * GET: the admin page's home. Four KV lists (of the free plan's 1,000 a day) and one D1 read;
 * counts only, so nothing private is in it.
 */
async function handleAdminOverview(request, env, deps, rest) {
  if (rest.length !== 0) throw notFound();
  const kv = await openAdmin(request, env, deps, 'GET');
  const [submissions, reports, feedback, bans, usage] = await Promise.all([
    listSubmissions(kv), countKeys(kv, 'rep:', Infinity), countKeys(kv, 'fb:', Infinity), countKeys(kv, 'ban:', Infinity),
    usageToday(env, deps.now()),
  ]);
  return json(200, {
    pending: submissions.length,
    oldestPendingAt: submissions.length ? submissions[0].receivedAt : null,
    reports,
    feedback,
    bans,
    usage,
    setup: setupOf(env),
  });
}

/** rest: [] for the collection, [id], or [id, 'rom' | 'cover' | 'publish']. */
async function handleAdminSubmissions(request, env, deps, rest, ctx) {
  let allow;
  if (rest.length === 0) allow = 'GET, POST';
  else if (rest.length === 1) allow = 'GET, DELETE';
  else if (rest.length === 2 && (rest[1] === 'rom' || rest[1] === 'cover')) allow = 'GET';
  else if (rest.length === 2 && rest[1] === 'publish') allow = 'POST';
  else throw notFound();
  const kv = await openAdmin(request, env, deps, allow);

  if (rest.length === 0) {
    if (request.method === 'POST') return handleSubmit(request, env, ctx, deps, { admin: true });
    return json(200, { submissions: await listSubmissions(kv) });
  }

  const id = rest[0];
  if (!isValidId(id)) throw notFound(); // checked before any KV access

  if (rest[1] === 'publish') return publishSubmission(request, env, deps, kv, id);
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
  const kv = await openAdmin(request, env, deps, allow);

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
  await putBan(kv, sha, banReason(body), deps.now());
  return json(200, { banned: true });
}

/** The optional `reason` of a ban: text of at most BAN_REASON_MAX characters, or undefined. */
const banReason = (body) => cleanText(body, 'reason', 'Reason', { required: false, max: BAN_REASON_MAX });

/** Bans a ROM by its SHA-256 (banning again overwrites); also used when a live game is removed. */
async function putBan(kv, sha, reason, nowMs) {
  const ban = { at: new Date(nowMs).toISOString() };
  if (reason !== undefined) ban.reason = reason;
  await kv.put(`ban:${sha}`, JSON.stringify(ban), { metadata: ban });
}

/**
 * The routes of a KV queue of JSON items under `prefix` (reports, feedback). rest: [] for the
 * list (GET, answered as { <name>: list(kv) }), or [id] for one item (GET, DELETE).
 */
function queueRoutes(prefix, name, list) {
  return async (request, env, deps, rest) => {
    let allow;
    if (rest.length === 0) allow = 'GET';
    else if (rest.length === 1) allow = 'GET, DELETE';
    else throw notFound();
    const kv = await openAdmin(request, env, deps, allow);

    if (rest.length === 0) return json(200, { [name]: await list(kv) });
    const id = rest[0];
    if (!isValidId(id)) throw notFound(); // checked before any KV access
    const text = await kv.get(`${prefix}${id}`);
    if (text === null) throw notFound();
    if (request.method === 'DELETE') {
      await kv.delete(`${prefix}${id}`);
      return json(200, { deleted: true });
    }
    return jsonText(200, text);
  };
}

const handleAdminReports = queueRoutes('rep:', 'reports', listReports);
const handleAdminFeedback = queueRoutes('fb:', 'feedback', listFeedback);

// ---------------------------------------------------------------------------------------------
// POST /api/admin/submissions/<id>/publish: approve a submission as one commit on GitHub.
//
// It must produce exactly what `tools/review.py approve` (which runs tools/add_game.py) writes:
// site/games/<slug>/<slug>.gbc, site/games/<slug>/cover.png, and the entry inserted first in
// site/games.json as text, every other byte unchanged. tests/admin-cases.json holds cases both
// sides run. The deploy build runs tools/validate.py, so a bad catalog would stop every deploy.
// ---------------------------------------------------------------------------------------------

/** 'Star Hopper: Deluxe!' -> 'star-hopper-deluxe', as tools/add_game.py `slugify`. */
export function slugify(title) {
  const trimDashes = (s) => s.replace(/^-+|-+$/g, '');
  let s = trimDashes(title.normalize('NFKD').replace(/[^\x00-\x7F]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-'));
  if (s.length > SLUG_MAX) {
    s = s.slice(0, SLUG_MAX);
    if (s.includes('-')) s = s.slice(0, s.lastIndexOf('-'));
    s = trimDashes(s);
  }
  return s;
}

/** A stored record back as upload-form fields, so the upload rules can run again (review.py too). */
function recordMeta(record) {
  const creator = record.creator && typeof record.creator === 'object' ? record.creator : {};
  return {
    updates: record.updates, title: record.title, description: record.description, controls: record.controls,
    creatorName: creator.name, creatorUrl: creator.url,
    tags: record.tags, sourceUrl: record.sourceUrl, license: record.license, concept: record.concept,
    verifiedOnChromatic: record.verifiedOnChromatic, contactEmail: record.contactEmail, confirmOriginal: true,
  };
}

/**
 * The catalog entry, keys in tools/add_game.py `build_entry` order. The contact email stays out.
 * `updatedAt` only for an update, which keeps the slug and the addedAt it was first published with.
 */
export function catalogEntry(meta, slug, addedAt, rom, updatedAt) {
  const entry = { slug, title: meta.title, description: meta.description };
  if (meta.controls) entry.controls = meta.controls;
  entry.creator = meta.creatorUrl ? { name: meta.creatorName, url: meta.creatorUrl } : { name: meta.creatorName };
  entry.tags = meta.tags;
  entry.addedAt = addedAt;
  if (updatedAt) entry.updatedAt = updatedAt;
  entry.rom = { path: `games/${slug}/${slug}.gbc`, sizeBytes: rom.sizeBytes, sha256: rom.sha256, cgb: rom.cgb };
  entry.cover = `games/${slug}/cover.png`;
  if (meta.sourceUrl) entry.sourceUrl = meta.sourceUrl;
  if (meta.license) entry.license = meta.license;
  entry.verifiedOnChromatic = meta.verifiedOnChromatic === true;
  if (meta.concept) entry.concept = meta.concept;
  return entry;
}

// games.json is edited as text, as tools/catalog.py does: find the "games" array, insert the new
// entry before the first element in the house format, and prove the result parses to exactly
// the old catalog with the entry added.

class CatalogShapeError extends Error {}

const skipWs = (text, i) => {
  while (i < text.length && ' \t\r\n'.includes(text[i])) i++;
  return i;
};

function skipString(text, i) {
  for (i += 1; i < text.length; i++) {
    if (text[i] === '\\') i++;
    else if (text[i] === '"') return i + 1;
  }
  throw new CatalogShapeError('unterminated string');
}

function skipValue(text, i) {
  if (text[i] === '"') return skipString(text, i);
  if (text[i] === '{' || text[i] === '[') {
    let depth = 0;
    while (i < text.length) {
      const c = text[i];
      if (c === '"') { i = skipString(text, i); continue; }
      if (c === '{' || c === '[') depth++;
      else if ((c === '}' || c === ']') && --depth === 0) return i + 1;
      i++;
    }
    throw new CatalogShapeError('unbalanced brackets');
  }
  while (i < text.length && !',}] \t\r\n'.includes(text[i])) i++;
  return i;
}

/** { open, close, elements: [[start, end]] } of the top-level "games" array, as catalog.py. */
export function locateGamesArray(text) {
  let i = skipWs(text, 0);
  if (text[i] !== '{') throw new CatalogShapeError('not a JSON object');
  i++;
  for (;;) {
    i = skipWs(text, i);
    if (i >= text.length || text[i] === '}') throw new CatalogShapeError('no top-level "games" array');
    if (text[i] === ',') { i++; continue; }
    if (text[i] !== '"') throw new CatalogShapeError('unexpected character');
    const keyEnd = skipString(text, i);
    const key = JSON.parse(text.slice(i, keyEnd));
    i = skipWs(text, keyEnd);
    if (text[i] !== ':') throw new CatalogShapeError("expected ':'");
    i = skipWs(text, i + 1);
    if (key === 'games') {
      if (text[i] !== '[') throw new CatalogShapeError('"games" is not an array');
      const open = i;
      const elements = [];
      for (i += 1; ;) {
        i = skipWs(text, i);
        if (i >= text.length) throw new CatalogShapeError('unterminated "games" array');
        if (text[i] === ']') return { open, close: i, elements };
        if (text[i] === ',') { i++; continue; }
        const end = skipValue(text, i);
        elements.push([i, end]);
        i = end;
      }
    }
    i = skipValue(text, i);
  }
}

function inlineJson(value) {
  if (Array.isArray(value)) return `[${value.map(inlineJson).join(', ')}]`;
  if (value !== null && typeof value === 'object') {
    const items = Object.entries(value);
    return items.length ? `{ ${items.map(([k, v]) => `${JSON.stringify(k)}: ${inlineJson(v)}`).join(', ')} }` : '{}';
  }
  return JSON.stringify(value);
}

const INLINE_KEYS = new Set(['creator', 'tags']);

/** An entry in the seeded style: 2-space nesting, `creator` and `tags` on one line. */
function formatEntry(entry, indent) {
  const pad = ' '.repeat(indent);
  const items = Object.entries(entry);
  const lines = ['{'];
  items.forEach(([k, v], n) => {
    const comma = n < items.length - 1 ? ',' : '';
    if (v !== null && typeof v === 'object' && !Array.isArray(v) && !INLINE_KEYS.has(k)) {
      const sub = Object.entries(v);
      lines.push(`${pad}  ${JSON.stringify(k)}: {`);
      sub.forEach(([sk, sv], m) => lines.push(`${pad}    ${JSON.stringify(sk)}: ${inlineJson(sv)}${m < sub.length - 1 ? ',' : ''}`));
      lines.push(`${pad}  }${comma}`);
    } else {
      lines.push(`${pad}  ${JSON.stringify(k)}: ${inlineJson(v)}${comma}`);
    }
  });
  lines.push(`${pad}}`);
  return lines.join('\n');
}

/** Catalog text with `entry` first in "games" and every other byte as it was. */
export function insertFirstEntry(text, entry) {
  const { open, close, elements } = locateGamesArray(text);
  let out;
  if (elements.length) {
    const first = elements[0][0];
    const lineStart = text.lastIndexOf('\n', first - 1) + 1;
    const indent = text.slice(lineStart, first).trim() === '' ? first - lineStart : 4;
    out = text.slice(0, first) + formatEntry(entry, indent) + ',' + text.slice(open + 1, first) + text.slice(first);
  } else {
    const lineStart = text.lastIndexOf('\n', open - 1) + 1;
    const lead = text.slice(lineStart, open);
    const base = lead.length - lead.trimStart().length;
    out = `${text.slice(0, open + 1)}\n${' '.repeat(base + 2)}${formatEntry(entry, base + 2)}\n${' '.repeat(base)}${text.slice(close)}`;
  }
  checkEdit(text, out, (games) => [entry, ...games]);
  return out;
}

/** Catalog text without element `index` of "games", every other byte as it was (catalog.py remove_entry). */
export function removeEntry(text, index) {
  const { open, close, elements } = locateGamesArray(text);
  if (!(index >= 0 && index < elements.length)) throw new CatalogShapeError(`no catalog entry at index ${index}`);
  let out;
  if (elements.length === 1) out = text.slice(0, open + 1) + text.slice(close);
  else if (index < elements.length - 1) out = text.slice(0, elements[index][0]) + text.slice(elements[index + 1][0]);
  else out = text.slice(0, elements[index - 1][1]) + text.slice(elements[index][1]);
  checkEdit(text, out, (games) => games.filter((_, i) => i !== index));
  return out;
}

/**
 * Catalog text with element `index` of "games" replaced by `entry` in the house format, at the
 * same place and indent, every other byte as it was (catalog.py replace_entry). Used by updates.
 */
export function replaceEntry(text, index, entry) {
  const { elements } = locateGamesArray(text);
  if (!(index >= 0 && index < elements.length)) throw new CatalogShapeError(`no catalog entry at index ${index}`);
  const [start, end] = elements[index];
  const lineStart = text.lastIndexOf('\n', start - 1) + 1;
  const indent = text.slice(lineStart, start).trim() === '' ? start - lineStart : 4;
  const out = text.slice(0, start) + formatEntry(entry, indent) + text.slice(end);
  checkEdit(text, out, (games) => games.map((g, i) => (i === index ? entry : g)));
  return out;
}

/** Proves an edit parses to exactly the old catalog with `change` applied to its games. */
function checkEdit(text, out, change) {
  const before = JSON.parse(text);
  const want = JSON.stringify({ ...before, games: change(before.games) });
  if (JSON.stringify(JSON.parse(out)) !== want) throw new CatalogShapeError('the edit did not produce the intended catalog');
}

// A 4 MiB ROM must encode inside the ~10 ms CPU budget. Native Uint8Array#toBase64 takes well
// under a millisecond; where it is missing, chunks of a multiple of 3 bytes (which join without
// padding in between) go through native btoa, which is close to the budget on its own.
const BASE64_CHUNK = 3 * 8192;

export function bytesToBase64(bytes) {
  if (typeof bytes.toBase64 === 'function') return bytes.toBase64();
  return chunkedBase64(bytes);
}

export function chunkedBase64(bytes) {
  const parts = [];
  for (let i = 0; i < bytes.length; i += BASE64_CHUNK) {
    parts.push(btoa(String.fromCharCode.apply(null, bytes.subarray(i, i + BASE64_CHUNK))));
  }
  return parts.join('');
}

/** { token, repo, branch } when publishing is set up, else null. */
function publishConfig(env) {
  const { GITHUB_TOKEN: token, GITHUB_REPO: repo } = env;
  const branch = typeof env.GITHUB_BRANCH === 'string' && env.GITHUB_BRANCH.trim() !== '' ? env.GITHUB_BRANCH.trim() : 'main';
  if (typeof token !== 'string' || token === '' || typeof repo !== 'string' || !GITHUB_REPO_PATTERN.test(repo.trim())) return null;
  if (!GITHUB_BRANCH_PATTERN.test(branch) || branch.includes('..')) return null;
  return { token, repo: repo.trim(), branch };
}

// What a commit does, for the failure messages: publishing a game, updating one, or removing one.
// `instead` is the offline way, for a catalog or folder the worker cannot edit safely.
const PUBLISHING = Object.freeze({ done: 'published', button: 'Approve & publish', instead: 'add this game with review.py instead' });
const UPDATING = Object.freeze({ done: 'updated', button: 'Publish update', instead: 'update this game with review.py instead' });
const REMOVING = Object.freeze({ done: 'removed', button: 'Remove', instead: 'remove the game with remove_game.py instead' });

/** A GitHub failure in words that name what to check; never the token or GitHub's own text. */
function githubError(status, step, config, action = PUBLISHING) {
  const where = `${config.repo} (branch ${config.branch})`;
  if (status === 401) return publishFailed(`GitHub did not accept GITHUB_TOKEN while ${step}. Check that the token is current and not expired.`);
  if (status === 403) return publishFailed(`GitHub refused access while ${step} in ${where}. Check that GITHUB_TOKEN has Contents read and write access to that repository and that the branch is not protected against it.`);
  if (status === 404) return publishFailed(`GitHub could not find what it needed while ${step}. Check GITHUB_REPO and GITHUB_BRANCH (now ${where}) and that GITHUB_TOKEN can see that repository.`);
  return publishFailed(`GitHub answered ${status} while ${step}. Nothing was ${action.done}; try again in a minute.`);
}

/**
 * One GitHub REST call, returning the parsed JSON (or the text, for `raw` file reads). `missing`
 * makes a 404 return null; `conflict` makes 409 and 422 a 409 publish_conflict. `action`
 * (PUBLISHING or REMOVING) words the failures.
 */
async function github(deps, config, step, method, path, { body, raw = false, missing = false, conflict = false, action = PUBLISHING } = {}) {
  const headers = {
    Accept: raw ? 'application/vnd.github.raw+json' : 'application/vnd.github+json',
    Authorization: `Bearer ${config.token}`,
    'User-Agent': 'brew-retro-admin',
    'X-GitHub-Api-Version': '2022-11-28',
  };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  let res;
  try {
    res = await deps.fetch(`${GITHUB_API}/repos/${config.repo}${path}`, {
      method, headers, body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch (err) {
    console.error('GitHub request failed', step, err);
    throw publishFailed(`Could not reach GitHub while ${step}. Nothing was ${action.done}; try again in a minute.`);
  }
  if (res.ok) return raw ? res.text() : res.json();
  if (missing && res.status === 404) return null;
  if (conflict && (res.status === 409 || res.status === 422)) {
    throw new ApiError(409, 'publish_conflict', `Someone else changed ${config.branch} while this was being ${action.done}. Nothing was ${action.done}; press ${action.button} again.`);
  }
  throw githubError(res.status, step, config, action);
}

/** A file in a Git Data API tree: new content, a blob's sha, or `sha: null` to delete it. */
const treeFile = (path, extra) => ({ path, mode: '100644', type: 'blob', ...extra });

const publishDisabled = () => new ApiError(503, 'publish_disabled', "Publishing isn't set up on this deployment: set GITHUB_TOKEN and GITHUB_REPO (and GITHUB_BRANCH if it isn't main).");

/** An optional JSON body: a request with neither Content-Type nor a Content-Length above 0 is {}. */
function readOptionalJson(request, max, fields) {
  const hasBody = request.headers.get('Content-Type') !== null || !['0', null].includes(request.headers.get('Content-Length'));
  return hasBody ? readJsonObject(request, max, fields) : {};
}

/** A real date from year 1 as YYYY-MM-DD, as tools/validate.py accepts. */
function isRealDate(value) {
  return typeof value === 'string' && DATE_PATTERN.test(value) && value >= '0001-01-01'
    && utcDay(Date.parse(`${value}T00:00:00Z`) || 0) === value;
}

/**
 * The optional { slug, addedAt, updatedAt, asNew } body; an empty POST is the same as {}. Only
 * the shapes are checked here: which fields fit depends on the record (see publishSubmission).
 */
async function readPublishBody(request) {
  const body = await readOptionalJson(request, PUBLISH_BODY_MAX, ['slug', 'addedAt', 'updatedAt', 'asNew']);
  if (body.slug !== undefined && !isValidSlug(body.slug)) throw badSlug();
  for (const field of ['addedAt', 'updatedAt']) {
    if (body[field] !== undefined && !isRealDate(body[field])) throw badBody(`${field} must be a real date as YYYY-MM-DD.`, field);
  }
  if (body.asNew !== undefined && typeof body.asNew !== 'boolean') throw badBody('asNew must be true or false.', 'asNew');
  return body;
}

/** The branch head, its tree and games.json at that commit (not env.ASSETS, which can be older). */
async function readBranchCatalog(gh, config) {
  const head = (await gh('reading the branch', 'GET', `/git/ref/heads/${config.branch}`)).object.sha;
  const baseTree = (await gh('reading the latest commit', 'GET', `/git/commits/${head}`)).tree.sha;
  const catalogText = await gh('reading games.json', 'GET', `/contents/${SITE_DIR_IN_REPO}/games.json?ref=${head}`, { raw: true });
  let games;
  try {
    games = JSON.parse(catalogText).games;
    if (!Array.isArray(games)) throw new CatalogShapeError('no "games" array');
  } catch (_) {
    throw publishFailed(`${SITE_DIR_IN_REPO}/games.json on ${config.branch} is not a valid catalog; fix it in the repository first.`);
  }
  return { head, baseTree, catalogText, games };
}

/** A catalog edit, or 502 publish_failed when the text cannot be edited safely. */
function editCatalog(config, action, edit) {
  try {
    return edit();
  } catch (err) {
    if (!(err instanceof CatalogShapeError) && !(err instanceof SyntaxError)) throw err;
    throw publishFailed(`${SITE_DIR_IN_REPO}/games.json on ${config.branch} could not be edited safely (${err.message}); ${action.instead}.`);
  }
}

// review.py re-applies the upload rules without the word lists; so does publishing.
const NO_WORDS = buildWordFilter({ blocked: [], flagged: [], commercial: [] });

/**
 * The submission, re-checked as review.py does before approving: the ROM matches its record, and
 * the ROM, cover and text still pass the upload rules (the word lists aside: a person has read
 * the text by now). Returns { record, meta, rom, romBytes, coverBytes }.
 */
async function loadPublishable(kv, id) {
  const [text, romBuf, coverBuf] = await Promise.all([
    kv.get(`sub:${id}`), kv.get(`rom:${id}`, { type: 'arrayBuffer' }), kv.get(`cover:${id}`, { type: 'arrayBuffer' }),
  ]);
  if (text === null || romBuf === null || coverBuf === null) throw notFound();
  const unfit = (why) => new ApiError(422, 'invalid_submission', `This submission can't be published: ${why}`);
  const record = JSON.parse(text);
  const romBytes = new Uint8Array(romBuf);
  const coverBytes = new Uint8Array(coverBuf);
  const sha = await sha256Hex(romBytes);
  if (!record.rom || record.rom.sha256 !== sha || record.rom.sizeBytes !== romBytes.length) throw unfit('the stored ROM does not match its record.');
  const romCheck = validateRomBytes(romBytes);
  if (!romCheck.ok) throw unfit(romCheck.message);
  const coverCheck = validateCoverBytes(coverBytes);
  if (!coverCheck.ok) throw unfit(coverCheck.message);
  let meta;
  try {
    meta = validateMeta(recordMeta(record), NO_WORDS);
  } catch (err) {
    if (err instanceof ApiError) throw unfit(`${err.field}: ${err.message}`);
    throw err;
  }
  return { record, meta, rom: { sizeBytes: romBytes.length, sha256: sha, cgb: romCheck.cgb }, romBytes, coverBytes };
}

/**
 * Publishing: a new game (insertFirstEntry), or, when the record `updates` a live game and the
 * body does not say `asNew`, an update of that game (replaceEntry). The record decides, so the
 * admin page and review.py cannot publish an update as a new game by accident; `asNew: true` is
 * the way out when the game it updates was removed since. A new game takes `slug` and `addedAt`;
 * an update keeps the game's slug and addedAt and takes `updatedAt` (default: today in UTC).
 */
async function publishSubmission(request, env, deps, kv, id) {
  const config = publishConfig(env);
  if (!config) throw publishDisabled();
  const body = await readPublishBody(request);
  const sub = await loadPublishable(kv, id);
  const today = utcDay(deps.now());
  if (sub.meta.updates !== undefined && body.asNew !== true) {
    if (body.slug !== undefined) throw badBody('An update keeps the address of the game it updates; leave the URL name out.', 'slug');
    if (body.addedAt !== undefined) throw badBody('An update keeps the date the game was first added; send updatedAt instead.', 'addedAt');
    return publishUpdate(deps, config, kv, id, sub, body.updatedAt === undefined ? today : body.updatedAt);
  }
  if (body.updatedAt !== undefined) throw badBody('updatedAt is only for an update of a live game.', 'updatedAt');
  const addedAt = body.addedAt === undefined ? today : body.addedAt;
  const slug = body.slug !== undefined ? body.slug : slugify(sub.meta.title);
  if (!slug) throw badBody("Couldn't make a URL name from this title; enter one.", 'slug');

  const gh = (step, method, path, opts = {}) => github(deps, config, step, method, path, opts);
  const { head, baseTree, catalogText, games } = await readBranchCatalog(gh, config);

  // A retry after a publish whose commit landed but whose clean-up did not: finish the clean-up.
  const live = games.find((g) => g && g.rom && g.rom.sha256 === sub.rom.sha256);
  if (live) {
    await deleteSubmission(kv, id);
    return json(200, { published: true, slug: live.slug, commit: head, alreadyPublished: true, updated: false });
  }
  const folder = `${SITE_DIR_IN_REPO}/games/${slug}`;
  if (games.some((g) => g && g.slug === slug)
    || (await gh('checking the game folder', 'GET', `/contents/${folder}?ref=${head}`, { missing: true })) !== null) {
    throw new ApiError(409, 'slug_taken', `The URL name "${slug}" is already used in the catalog; choose another.`, 'slug');
  }

  const entry = catalogEntry(sub.meta, slug, addedAt, sub.rom);
  const catalog = editCatalog(config, PUBLISHING, () => insertFirstEntry(catalogText, entry));
  const commit = await commitGame(gh, config, {
    head, baseTree, folder, slug, sub, catalog,
    message: `Add ${entry.title} by ${entry.creator.name}\n\nPublished from the Brew Retro admin page (submission ${id}).`,
  });

  // Only now, as review.py approve: the game is in the repository, so the submission goes.
  await deleteSubmission(kv, id);
  return json(200, { published: true, slug, commit, alreadyPublished: false, updated: false });
}

/**
 * The one commit of a publish: the ROM and cover in the game's folder, the new games.json, and
 * `remove` (files to delete, for an update whose old files had other names). Moves the branch
 * without force: if it moved meanwhile, 409 publish_conflict and nothing changed.
 */
async function commitGame(gh, config, { head, baseTree, folder, slug, sub, catalog, message, remove = [], action = PUBLISHING }) {
  const blob = (bytes) => gh('uploading the files', 'POST', '/git/blobs', { body: { content: bytesToBase64(bytes), encoding: 'base64' }, action });
  const [romBlob, coverBlob] = await Promise.all([blob(sub.romBytes), blob(sub.coverBytes)]);
  const tree = await gh('writing the files', 'POST', '/git/trees', {
    body: {
      base_tree: baseTree,
      tree: [
        treeFile(`${folder}/${slug}.gbc`, { sha: romBlob.sha }),
        treeFile(`${folder}/cover.png`, { sha: coverBlob.sha }),
        treeFile(`${SITE_DIR_IN_REPO}/games.json`, { content: catalog }),
        ...remove.map((path) => treeFile(path, { sha: null })),
      ],
    },
    action,
  });
  const commit = await gh('making the commit', 'POST', '/git/commits', { body: { message, tree: tree.sha, parents: [head] }, action });
  await gh('moving the branch', 'PATCH', `/git/refs/heads/${config.branch}`, { body: { sha: commit.sha, force: false }, conflict: true, action });
  return commit.sha;
}

/**
 * An update of a live game, as tools/add_game.py plan_update writes it: the new ROM and cover over
 * the old ones in site/games/<slug>/, and the entry replaced in place with the submission's fields,
 * keeping its slug and addedAt and setting updatedAt. Old files under other names in that folder
 * (a ROM or cover path the entry pointed at) go in the same commit. Plays and likes are keyed by
 * the slug, so they stay. Retry-safe: a catalog that already lists this ROM means the update
 * landed, and only the clean-up is finished.
 */
async function publishUpdate(deps, config, kv, id, sub, updatedAt) {
  const slug = sub.meta.updates;
  const gh = (step, method, path, opts = {}) => github(deps, config, step, method, path, { ...opts, action: UPDATING });
  const { head, baseTree, catalogText, games } = await readBranchCatalog(gh, config);

  const live = games.find((g) => g && g.rom && g.rom.sha256 === sub.rom.sha256);
  if (live) {
    await deleteSubmission(kv, id);
    return json(200, { published: true, slug: live.slug, commit: head, alreadyPublished: true, updated: true });
  }
  const index = games.findIndex((g) => g && g.slug === slug);
  if (index === -1) {
    throw new ApiError(404, 'unknown_game', `"${slug}" is not in the library any more, so there is nothing to update. Publish it as a new game instead.`, 'updates');
  }
  const old = games[index];
  if (!isRealDate(old.addedAt)) throw publishFailed(`The catalog entry for "${slug}" has no valid addedAt; ${UPDATING.instead}.`);
  if (updatedAt < old.addedAt) throw badBody(`updatedAt can't be before the game was first added (${old.addedAt}).`, 'updatedAt');

  const entry = catalogEntry(sub.meta, slug, old.addedAt, sub.rom, updatedAt);
  const catalog = editCatalog(config, UPDATING, () => replaceEntry(catalogText, index, entry));
  const folder = `${SITE_DIR_IN_REPO}/games/${slug}`;
  const present = new Set(await listRepoFiles(deps, config, folder, head, UPDATING));
  const kept = new Set([`${folder}/${slug}.gbc`, `${folder}/cover.png`]);
  const remove = [old.rom && old.rom.path, old.cover]
    .filter((p) => typeof p === 'string')
    .map((p) => `${SITE_DIR_IN_REPO}/${p}`)
    .filter((p, i, all) => p.startsWith(`${folder}/`) && !kept.has(p) && present.has(p) && all.indexOf(p) === i);
  const commit = await commitGame(gh, config, {
    head, baseTree, folder, slug, sub, catalog, remove, action: UPDATING,
    message: `Update ${entry.title} by ${entry.creator.name}\n\nPublished from the Brew Retro admin page (submission ${id}, a new version of ${slug}).`,
  });
  await deleteSubmission(kv, id);
  return json(200, { published: true, slug, commit, alreadyPublished: false, updated: true });
}

// ---------------------------------------------------------------------------------------------
// DELETE /api/admin/games/<slug>: take a live game out of the library as one commit on GitHub.
//
// It must make exactly what `tools/remove_game.py <slug> --yes` makes: the entry removed from
// site/games.json as text (catalog.py remove_entry, every other byte unchanged) and every file
// under site/games/<slug>/ deleted. tests/admin-cases.json holds removals both sides run. The
// game's play counts and likes in D1 are left alone on purpose: the public pages only show games
// in the catalog, and publishing it again under the same URL name brings them back.
// ---------------------------------------------------------------------------------------------

/** The optional { ban, reason } body; an empty DELETE is the same as {}. */
async function readRemoveBody(request) {
  const body = await readOptionalJson(request, BAN_BODY_MAX, ['ban', 'reason']);
  if (body.ban !== undefined && typeof body.ban !== 'boolean') throw badBody('ban must be true or false.', 'ban');
  return { ban: body.ban === true, reason: banReason(body) };
}

/** Every file under `folder` at commit `ref`, as repository paths (subfolders too); [] when there is no folder. */
async function listRepoFiles(deps, config, folder, ref, action = REMOVING) {
  const path = folder.split('/').map(encodeURIComponent).join('/');
  const listing = await github(deps, config, 'listing the game\'s files', 'GET', `/contents/${path}?ref=${ref}`, { missing: true, action });
  if (listing === null) return [];
  if (!Array.isArray(listing)) throw publishFailed(`${folder} on ${config.branch} is not a folder; ${action.instead}.`);
  const files = [];
  for (const item of listing) {
    const itemPath = item && typeof item.path === 'string' ? item.path : '';
    if (!itemPath.startsWith(`${folder}/`)) throw publishFailed(`GitHub listed an unexpected file in ${folder}; nothing was ${action.done}.`);
    if (item.type === 'dir') files.push(...await listRepoFiles(deps, config, itemPath, ref, action));
    else files.push(itemPath);
  }
  return files;
}

/** rest: [slug]. DELETE only. */
async function handleAdminGames(request, env, deps, rest) {
  if (rest.length !== 1) throw notFound();
  const kv = await openAdmin(request, env, deps, 'DELETE');
  const slug = rest[0];
  if (!isValidSlug(slug)) throw badSlug(); // checked before GitHub is asked anything
  const config = publishConfig(env);
  if (!config) throw publishDisabled();
  const { ban, reason } = await readRemoveBody(request);

  const gh = (step, method, path, opts = {}) => github(deps, config, step, method, path, { ...opts, action: REMOVING });
  const { head, baseTree, catalogText, games } = await readBranchCatalog(gh, config);
  const index = games.findIndex((g) => g && g.slug === slug);
  if (index === -1) throw unknownGame(); // also a retry after a removal that landed
  const entry = games[index];
  let catalog;
  try {
    catalog = removeEntry(catalogText, index);
  } catch (err) {
    if (!(err instanceof CatalogShapeError) && !(err instanceof SyntaxError)) throw err;
    throw publishFailed(`${SITE_DIR_IN_REPO}/games.json on ${config.branch} could not be edited safely (${err.message}); remove this game with remove_game.py instead.`);
  }
  const files = await listRepoFiles(deps, config, `${SITE_DIR_IN_REPO}/games/${slug}`, head);

  const title = typeof entry.title === 'string' && entry.title ? entry.title : slug;
  const creator = entry.creator && typeof entry.creator.name === 'string' ? entry.creator.name : '';
  const tree = await gh('writing the files', 'POST', '/git/trees', {
    body: {
      base_tree: baseTree,
      tree: [treeFile(`${SITE_DIR_IN_REPO}/games.json`, { content: catalog }), ...files.map((path) => treeFile(path, { sha: null }))],
    },
  });
  const commit = await gh('making the commit', 'POST', '/git/commits', {
    body: {
      message: `Remove ${title}${creator ? ` by ${creator}` : ''}\n\nRemoved from the Brew Retro admin page.`,
      tree: tree.sha,
      parents: [head],
    },
  });
  await gh('moving the branch', 'PATCH', `/git/refs/heads/${config.branch}`, { body: { sha: commit.sha, force: false }, conflict: true });

  // Only now that the game is out of the repository: ban its ROM, as `review.py ban` would. A
  // failed ban does not undo the removal; the answer says it was not banned.
  let banned = false;
  const sha = entry.rom && typeof entry.rom.sha256 === 'string' ? entry.rom.sha256.toLowerCase() : '';
  if (ban && SHA256_PATTERN.test(sha)) {
    try {
      await putBan(kv, sha, reason, deps.now());
      banned = true;
    } catch (err) {
      console.error('ban after removing a game failed', err);
    }
  }
  return json(200, { removed: true, slug, title, commit: commit.sha, banned });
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
// Game page previews. game.html is built in the browser, but link previews and search engines
// read the HTML without running its scripts, so the page is sent with the game's own title,
// description, canonical address, link-preview tags and schema.org data in its <head>:
// everything between the page-meta comments in site/game.html is replaced. The card image,
// cards/<slug>.png, is drawn at build time by tools/package.py, so nothing is drawn here.
// tools/pagemeta.py is the local copy (tools/serve.py); tests/page-meta-cases.json holds heads
// both must produce byte for byte.
//
// Cost: every view of a game page runs this worker once (site/_routes.json sends /game.html and
// /game here), which counts against the daily request limit. The page and games.json are read
// through ASSETS (subrequests, not invocations) at most once a minute per isolate.
// ---------------------------------------------------------------------------------------------

// The public site's address for absolute links. Must match PUBLIC_ORIGIN in tools/rules.py.
export const PUBLIC_ORIGIN = 'https://playbrewretro.com';
export const PAGE_META_BEGIN = '<!-- page-meta -->';
export const PAGE_META_END = '<!-- /page-meta -->';
const GAME_PAGE_PATHS = new Set(['/game.html', '/game']);
// Pages serves game.html at /game and redirects /game.html there, so the page is read from /game
// (and from /game.html should that ever answer instead); answering /game.html directly saves the
// visitor that redirect, and this worker a second run.
const GAME_PAGE_ASSETS = Object.freeze(['/game', '/game.html']);
const GAME_PAGE_MAX_AGE = 300;
const PAGE_CACHE_MS = 60 * 1000;
const CARD_WIDTH = 1200;
const CARD_HEIGHT = 630;
const ASSET_VERSION_LENGTH = 12;
// Characters that could close the <script> element or confuse an HTML parser, as JSON escapes.
const SCRIPT_ESCAPES = { '<': '\\u003c', '>': '\\u003e', '&': '\\u0026', '\u2028': '\\u2028', '\u2029': '\\u2029' };

// Per-isolate copies of game.html and the games list, keyed on the ASSETS binding like the slug set.
const pageState = { assets: null, at: 0, page: null, games: null };

/** Forgets the cached page and games list; the browser tests call it between cases. */
export function resetPageState() {
  pageState.assets = null;
  pageState.at = 0;
  pageState.page = null;
  pageState.games = null;
}

/** As tagLabel in site/assets/js/format.js. */
const tagLabel = (tag) => (tag === 'rpg' ? 'RPG' : tag.charAt(0).toUpperCase() + tag.slice(1));

const gamePageUrl = (slug) => `${PUBLIC_ORIGIN}/game.html?g=${encodeURIComponent(slug)}`;

/** An entry with what a head needs; anything else is treated as an unknown game. */
function isListable(game) {
  return Boolean(game) && typeof game === 'object' && isValidSlug(game.slug)
    && typeof game.title === 'string' && game.title !== ''
    && (game.description === undefined || typeof game.description === 'string')
    && Boolean(game.creator) && typeof game.creator === 'object' && typeof game.creator.name === 'string';
}

export function findListedGame(games, slug) {
  if (!Array.isArray(games)) return null;
  const game = games.find((g) => g && typeof g === 'object' && g.slug === slug);
  return game && isListable(game) ? game : null;
}

/**
 * `?v=<first 12 hex of the ROM's SHA-256>`, or '' without one. ROMs, covers and cards are cached
 * for a day (site/_headers) under addresses an update keeps, so every place that links one adds
 * this: a new build is a new address. Also site/assets/js/catalog.js, site/play/session.js,
 * site/admin/library.js and tools/pagemeta.py.
 */
function assetVersion(game) {
  const sha = game.rom && typeof game.rom.sha256 === 'string' ? game.rom.sha256 : '';
  return SHA256_PATTERN.test(sha) ? `?v=${sha.slice(0, ASSET_VERSION_LENGTH)}` : '';
}

/** JSON for inside a <script> element, with the characters that could close it escaped. */
function scriptJson(value) {
  return JSON.stringify(value).replace(/[<>&\u2028\u2029]/g, (c) => SCRIPT_ESCAPES[c]);
}

/** The lines that go between the page-meta comments for one game. */
export function gameHead(game) {
  const { title, creator } = game;
  const name = `${title} by ${creator.name}`;
  // Exactly what game.js sets once it runs, so the two never disagree.
  const description = game.description || `${title}, a homebrew Game Boy Color game on Brew Retro.`;
  const url = gamePageUrl(game.slug);
  // The card is redrawn when an update brings a new cover, under the same name; the ROM's hash in
  // the address makes previews fetch the new one (as the site does for ROMs and covers).
  const image = `${PUBLIC_ORIGIN}/cards/${encodeURIComponent(game.slug)}.png${assetVersion(game)}`;
  const author = { '@type': 'Person', name: creator.name };
  if (typeof creator.url === 'string' && /^https?:\/\//.test(creator.url)) author.url = creator.url;
  const data = {
    '@context': 'https://schema.org', '@type': 'VideoGame', name: title,
    description, url, image, author, gamePlatform: 'Game Boy Color',
  };
  const tags = (Array.isArray(game.tags) ? game.tags : []).filter((t) => typeof t === 'string' && t).map(tagLabel);
  if (tags.length) data.genre = tags;
  if (typeof game.addedAt === 'string' && DATE_PATTERN.test(game.addedAt)) data.datePublished = game.addedAt;
  if (typeof game.updatedAt === 'string' && DATE_PATTERN.test(game.updatedAt)) data.dateModified = game.updatedAt;
  const meta = (attr, key, value) => `  <meta ${attr}="${key}" content="${escapeHtml(value)}">`;
  return [
    `  <title>${escapeHtml(name)} — Brew Retro</title>`,
    meta('name', 'description', description),
    `  <link rel="canonical" href="${escapeHtml(url)}">`,
    meta('property', 'og:site_name', 'Brew Retro'),
    meta('property', 'og:type', 'website'),
    meta('property', 'og:title', name),
    meta('property', 'og:description', description),
    meta('property', 'og:url', url),
    meta('property', 'og:image', image),
    meta('property', 'og:image:width', CARD_WIDTH),
    meta('property', 'og:image:height', CARD_HEIGHT),
    meta('property', 'og:image:alt', `The cover of ${title}, on a cartridge`),
    meta('name', 'twitter:card', 'summary_large_image'),
    `  <script type="application/ld+json">${scriptJson(data)}</script>`,
  ].join('\n');
}

/** The page with its page-meta block replaced by `head`, or null when it has no such block. */
export function injectHead(page, head) {
  const start = page.indexOf(PAGE_META_BEGIN);
  const end = start >= 0 ? page.indexOf(PAGE_META_END, start + PAGE_META_BEGIN.length) : -1;
  if (end < 0) return null;
  // Slices, not String#replace: a replacement string would give `$&` and friends a meaning.
  return `${page.slice(0, start)}${PAGE_META_BEGIN}\n${head}\n  ${page.slice(end)}`;
}

/** game.html as ASSETS serves it ({ text, headers }), or null when it cannot be read. */
async function readGamePage(request, env) {
  for (const path of GAME_PAGE_ASSETS) {
    const res = await env.ASSETS.fetch(new Request(new URL(path, request.url)));
    if (res.status === 200) return { text: await res.text(), headers: new Headers(res.headers) };
  }
  return null;
}

/** The page and the games list, each read at most once a minute per isolate. */
async function gamePageParts(request, env, nowMs) {
  const fresh = pageState.assets === env.ASSETS && nowMs - pageState.at < PAGE_CACHE_MS && nowMs >= pageState.at;
  if (fresh && pageState.page && pageState.games) return pageState;
  const page = await readGamePage(request, env);
  if (!page) return { page: null, games: null };
  let games = null;
  try {
    games = await fetchCatalogGames(request, env);
  } catch (err) {
    // The page still works without its preview: it is served with the site-wide tags.
    console.error('games.json read failed', err);
    return { page, games: null };
  }
  Object.assign(pageState, { assets: env.ASSETS, at: nowMs, page, games });
  return pageState;
}

async function serveGamePage(request, env, deps, url) {
  if (request.method !== 'GET' && request.method !== 'HEAD') return env.ASSETS.fetch(request);
  const { page, games } = await gamePageParts(request, env, deps.now());
  // Without the page itself, ASSETS answers as it would without this worker.
  if (!page) return env.ASSETS.fetch(request);
  const game = findListedGame(games, url.searchParams.get('g') || '');
  const html = game ? injectHead(page.text, gameHead(game)) : null;
  const headers = new Headers(page.headers);
  for (const name of ['Content-Length', 'Content-Encoding', 'ETag', 'Last-Modified']) headers.delete(name);
  headers.set('Cache-Control', `public, max-age=${GAME_PAGE_MAX_AGE}`);
  if (!headers.has('Content-Type')) headers.set('Content-Type', 'text/html; charset=utf-8');
  // No game (or none of its tags) means nothing worth indexing; the admin host is never indexed.
  if (!html || (adminHost(env) !== null && url.hostname === adminHost(env))) headers.set('X-Robots-Tag', 'noindex');
  return new Response(request.method === 'HEAD' ? null : (html || page.text), { status: 200, headers });
}

// ---------------------------------------------------------------------------------------------
// The admin page: static files, served only on ADMIN_HOST when it is set
// ---------------------------------------------------------------------------------------------

const isAdminPagePath = (path) => path === '/admin' || path.startsWith('/admin/');

// A path that never exists, so ASSETS answers with the site's own 404 page as for any other
// missing file (asking for /404.html directly would only be redirected to /404).
const MISSING_PATH = '/admin-is-not-here';

async function serveAdminPage(request, env, url) {
  if (!onAdminHost(env, url)) {
    const missing = await env.ASSETS.fetch(new Request(new URL(MISSING_PATH, url)));
    return new Response(missing.body, { status: 404, headers: missing.headers });
  }
  const res = await env.ASSETS.fetch(request);
  const out = new Response(res.body, res);
  out.headers.set('X-Robots-Tag', 'noindex');
  out.headers.set('Content-Security-Policy', "frame-ancestors 'none'");
  out.headers.set('Referrer-Policy', 'no-referrer');
  return out;
}

// ---------------------------------------------------------------------------------------------
// Router
// ---------------------------------------------------------------------------------------------

const PUBLIC_ROUTES = {
  '/api/submissions': ['POST', handleSubmit],
  '/api/reports': ['POST', handleReport],
  '/api/feedback': ['POST', handleFeedback],
  '/api/stats': ['GET', handleStats],
  '/api/plays': ['POST', handlePlay],
  '/api/likes': ['POST', handleLike],
};
const ADMIN_PREFIX = '/api/admin/';
const ADMIN_ROUTES = {
  session: handleAdminSession,
  overview: handleAdminOverview,
  submissions: handleAdminSubmissions,
  games: handleAdminGames,
  bans: handleAdminBans,
  reports: handleAdminReports,
  feedback: handleAdminFeedback,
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
    return handler(request, env, deps, rest, ctx);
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
 * The real entry point, with injectable dependencies for tests: the clock, randomness (the usage
 * sample), outbound fetch, the cache, and `wordLists` ({ blocked, flagged, commercial, allowed }),
 * a test-only stand-in for the real moderation lists so tests never need to spell out offensive words.
 */
export async function handle(request, env, ctx, deps = {}) {
  const d = {
    now: deps.now || (() => Date.now()),
    random: deps.random || Math.random,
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
  sampleUsage(request, env, ctx, d);

  if (isWorkerSourcePath(path)) {
    return new Response('Not found', {
      status: 404,
      headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' },
    });
  }
  if (isAdminPagePath(path)) return serveAdminPage(request, env, url);
  if (GAME_PAGE_PATHS.has(path)) {
    try {
      return await serveGamePage(request, env, d, url);
    } catch (err) {
      // A preview is never worth a broken page: fall back to the static file.
      console.error('game page preview failed', err && err.stack ? err.stack : err);
      return env.ASSETS.fetch(request);
    }
  }
  // _routes.json keeps other static paths away from this worker; should one arrive, pass it on.
  if (!path.startsWith('/api/')) return env.ASSETS.fetch(request);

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
