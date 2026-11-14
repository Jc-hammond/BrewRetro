# Chromatic Hub architecture

How the system works today. The code is the source of truth; this file says where to look.
The three build briefs in [`specs/`](specs/) are history and may be out of date.

## The pieces

| Folder | What it is |
|---|---|
| `site/` | Everything that is deployed. Static HTML, CSS and browser-native ES modules (no build step), the catalog, the ROMs, the emulator, and `_worker.js`. Everything in it is public except `_worker.js`, which Cloudflare runs instead of serving. |
| `site/_worker.js` | The whole backend: one plain-JavaScript ES module (Cloudflare Pages "advanced mode"). |
| `site/games.json`, `site/games/<slug>/` | The catalog and each game's `<slug>.gbc` and `cover.png`. |
| `site/play/` | The player, `play/index.html`: a handheld-shaped frame around the binjgb emulator. Built to be iframed. |
| `site/assets/` | CSS, the site's JavaScript and the icon. `assets/js/dev/` holds test-only stand-ins that are served locally but never deployed. |
| `site/vendor/binjgb/` | The emulator (binjgb by Ben Smith, MIT), unmodified. |
| `tools/` | The owner's command-line tools: Python 3.9, standard library only. |
| `tests/` | Python `unittest` tests for the tools, and `tests/worker/`, browser tests for `_worker.js`. |
| `docs/` | This file and the historical build briefs. |
| `.local/` | Local development data, created on demand and git-ignored: pending submissions and the stats database. |

## Request flow

```
browser ── GET /, /game.html?g=…, /play/…, /games/… ──► Cloudflare Pages ──► _worker.js ──► env.ASSETS (static files)
        └─ /api/… ─────────────────────────────────────────────────────► _worker.js ──► KV SUBMISSIONS, D1 DB
```

Every request reaches `_worker.js` (`export default { fetch }` → `handle()`). Paths outside
`/api/` go to `env.ASSETS.fetch(request)` unchanged, except that 200/206/304 answers for
`/vendor/` and `/games/` get `Cache-Control: public, max-age=86400`; `games.json` and the HTML
keep Cloudflare's defaults so a deploy shows up at once. `/_worker.js` itself is answered with a
plain 404. All site URLs are relative, so the static part also works from a sub-path.

The pages fetch `games.json` once, render the library or a game page, fetch `api/stats` without
blocking, and embed the player in an iframe. The player fetches `../games.json` and the ROM, runs
binjgb, and posts `../api/plays` once per page load when a catalog game starts.

## The catalog: `site/games.json`

```json
{
  "version": 1,
  "games": [
    {
      "slug": "meteor-mayhem",
      "title": "Meteor Mayhem",
      "description": "Plain text.",
      "creator": { "name": "Nirmal Utwani", "url": "https://…" },
      "tags": ["arcade", "shooter"],
      "addedAt": "2026-11-13",
      "rom": { "path": "games/meteor-mayhem/meteor-mayhem.gbc", "sizeBytes": 32768, "sha256": "…", "cgb": "only" },
      "cover": "games/meteor-mayhem/cover.png",
      "sourceUrl": "https://…",
      "license": "MIT",
      "verifiedOnChromatic": false,
      "concept": "Used by the Remix prompt; falls back to the description."
    }
  ]
}
```

Optional: `creator.url`, `sourceUrl`, `license`, `concept`. Readers ignore unknown fields. New
entries go first. The rules are enforced by `tools/validate.py` (source of truth) and run by
`package.py` before every deploy:

- `slug`: `^[a-z0-9]+(-[a-z0-9]+)*$`, at most 48 characters, unique.
- `title` 1–60 characters, `description` 1–280, `license` 1–40, `concept` 1–600; `creator.name` non-empty.
- `creator.url`, `sourceUrl`: `http:` or `https:` URLs.
- `tags`: 1–3 distinct values from `action adventure arcade platformer puzzle racing rpg shooter sports strategy other`.
- `addedAt`: a real date, `YYYY-MM-DD`.
- `rom.path` must be `games/<slug>/<slug>.gbc`; `sizeBytes`, `sha256` (lowercase hex) and `cgb`
  (`only` for header byte 0x143 = 0xC0, `enhanced` for 0x80) must match the file; no two entries
  may share a ROM.
- The ROM must pass `tools/gbrom.py`: correct Nintendo logo and header checksum, a CGB flag, a
  power-of-two size from 32 KiB to 8 MiB matching header byte 0x148, a `.gbc` name.
- `cover`: a 160x144 PNG inside `site/`.

`tools/catalog.py` edits the file as text (insert first / remove one entry) so every other entry
keeps its exact bytes.

## HTTP API

Implemented by `site/_worker.js`; mirrored for local development by `tools/localapi.py`. JSON
responses carry `Cache-Control: no-store` (except `GET /api/stats`), `X-Content-Type-Options:
nosniff`, a `default-src 'none'` CSP and `Referrer-Policy: no-referrer`; there are no CORS
headers. Errors are `{ "error": { "code", "message", "field" } }` with `field` null when no
single field is at fault.

| Method and path | Auth | Purpose |
|---|---|---|
| `POST /api/submissions` | none | Submit a game: multipart `rom` (file), `cover` (file), `meta` (JSON text), `website` (honeypot). `201 { "id" }`. |
| `GET /api/admin/submissions` | admin | Pending summaries `{ submissions: [{ id, title, creatorName, receivedAt, sizeBytes, sha256 }] }`, oldest first. |
| `GET /api/admin/submissions/<id>` | admin | The full stored record (includes the private contact email). |
| `GET /api/admin/submissions/<id>/rom` | admin | ROM bytes, `application/octet-stream`, `attachment; filename="<id>.gbc"`. |
| `GET /api/admin/submissions/<id>/cover` | admin | Cover bytes, `image/png`. |
| `DELETE /api/admin/submissions/<id>` | admin | Remove a submission and its keys. `200 { "deleted": true }`. |
| `GET /api/stats` | none | `{ games: { <slug>: { plays, plays7d, likes } }, generatedAt }`, `Cache-Control: public, max-age=60`, cached in the Workers cache keyed without the query string. Games with no activity are absent. |
| `POST /api/plays` | none | `{ slug, voter }` → `{ counted }`: at most one play per voter per game per UTC day. |
| `POST /api/likes` | none | `{ slug, voter, liked }` → `{ liked, likes }`: idempotent. |

Other `/api/` paths: 404 `not_found`. Wrong method: 405 `method_not_allowed` with `Allow`.
Unexpected failures: 500 `internal` with a generic message (details go to the log).

**Submissions**, checked in this order: `Content-Length` missing or over 3 MiB → 413 `too_large`
(body not read); `SUBMISSIONS` unbound → 503 `storage_unavailable`; 5 accepted submissions per
client per UTC day → 429 `rate_limited`; unparsable multipart → 400 `invalid_field`; honeypot
filled → a fake 201 (nothing stored or counted); `meta` fields → 400 `invalid_field` with the
field; ROM → 400 `invalid_rom`; cover → 400 `invalid_cover`; ROM already pending or in the live
catalog → 409 `duplicate`; 100 pending → 503 `queue_full`. Then it stores, counts the client,
and when `DISCORD_WEBHOOK_URL` is set posts a one-line announcement (no email, mentions
suppressed) in `ctx.waitUntil`. Ids are `<Date.now() in base 36>-<8 random hex>`.

**Admin** routes need `Authorization: Bearer <ADMIN_TOKEN>`, compared in constant time. With no
token configured, or one under 16 characters: 503 `admin_disabled`. Wrong or missing token: 401
`unauthorized`. Ids must match `^[a-z0-9]{6,12}-[0-9a-f]{8}$` before any storage access (else 404).

**Stats** POSTs: `Content-Type: application/json`, body at most 1 KB (413 `too_large`), a JSON
object with only the listed fields (400 `invalid_field`), a `slug` of the right shape that is in
`games.json` (404 `unknown_game`; the slug set is cached for 60 s), a `voter` of 32 lowercase hex
(400 `invalid_field`), `liked` a boolean. Per client per UTC day: 300 plays and 60 like changes
(429 `rate_limited`). `DB` unbound → 503 `stats_unavailable` on all three routes; the rest of the
site is unaffected. Clients are identified only by SHA-256 of IP address + UTC day.

## Storage

**KV namespace `SUBMISSIONS`** (pending queue only):

| Key | Value |
|---|---|
| `sub:<id>` | Record JSON; KV metadata holds the list summary `{ title, creatorName, receivedAt, sizeBytes, sha256 }`. Written last. |
| `rom:<id>`, `cover:<id>` | ROM and cover bytes. |
| `sha:<sha256>` | `<id>`: the pending-duplicate index. |
| `rl:<YYYY-MM-DD>:<sha256(ip + day)>` | Accepted submissions that day; 2-day TTL. |

The record: `id, receivedAt, title, description, creator { name, url? }, tags, sourceUrl?,
license?, concept?, verifiedOnChromatic, contactEmail, rom { sizeBytes, sha256, cgb,
headerTitle }, cover { sizeBytes }`. The contact email is never published; `review.py approve`
does not copy it into `site/`.

**D1 database `DB`** (play counts and likes). The worker creates the tables itself on first use.
Every SQL statement lives between `/* SQL:BEGIN */` and `/* SQL:END */` in `_worker.js`;
`tools/statsdb.py` reads that block and runs the same statements on sqlite3.

| Table | Rows |
|---|---|
| `play_days (slug, day, count)` | Daily play totals per game. Kept forever. |
| `play_marks (slug, voter, day, req)` | One row per voter per game per day, so a play counts once. |
| `likes (slug, voter)` | One row per like. |
| `rate_limits (day, key, kind, count)` | Per-client daily counters, `kind` `play` or `like`. |

`play_marks` and `rate_limits` rows older than 2 days are pruned at most once an hour per isolate.

**Browser storage** (same origin; every access guarded). The keys are defined in
`site/assets/js/contract.js` and `site/play/config.js`:

| Key | Where | Value |
|---|---|---|
| `chromatic-hub:voter` | localStorage | Anonymous voter id: 16 random bytes as hex. In-memory when storage is blocked. |
| `chromatic-hub:likes` | localStorage | JSON array of liked slugs. |
| `chromatic-hub:shell` | localStorage | Shell colour id: `wave` (default), `inferno`, `leaf`, `bubblegum`, `volt`, `midnight`. Also the site's accent; changes spread by `storage` events. |
| `chromatic-hub-upload-draft` | sessionStorage | The upload form's text fields, tags and "played on a Chromatic" tick, so a reload loses nothing. |
| IndexedDB `chromatic-hub-player`, store `saves` | IndexedDB | Battery saves keyed by ROM sha256, with `chromatic-hub-save:<sha256>` in localStorage as the fallback. |

## Pages and the player

| URL | What |
|---|---|
| `index.html?q=&tag=&sort=` | The library; `sort` is `new` (default), `plays`, `trending` (plays in the last 7 days), `likes` or `az`. |
| `game.html?g=<slug>` | A game page: player, Download, Install/Try/Remix prompts for Codex, share and embed, play count and Like. |
| `upload.html` | Submit a game in four steps shown as LEDs (insert the ROM, play it and print a cover, write the label, send), with a live cartridge preview. |
| `about.html`, `404.html` | About and rules; not found. |
| `play/index.html?g=<slug>` | The player, also the public embed URL. |

Player URL parameters (`site/play/config.js`): `g=<slug>` plays a catalog game; `local=1`
(without `g`) waits for a ROM from the parent frame and saves or counts nothing; `ui=device` or
`ui=screen` forces the layout (otherwise device when width / height ≤ 0.8); `debug` exposes
read-only diagnostics.

Player messages (`site/play/parent.js`). To `window.parent`, target origin `*`:
`{ source: "chromatic-hub-player", type, slug }` with `type` `ready`, `started` (once per page
load), `paused`, `resumed`, or `error` (plus `code`: `no-game`, `unknown-game`, `catalog`, `rom`,
`wasm`, `emulator`, and `message`); and `{ source, type: "shell", shell }` when the visitor picks
a colour. From a same-origin parent only, `{ target: "chromatic-hub-player", type, … }`:
`load-rom` with `rom` (ArrayBuffer) and `title`, and `capture`, answered with
`{ source, type: "capture", png }` or `{ source, type: "error", code: "not-running" }`.

## Validation limits and their copies

Some rules are needed in the browser, the worker and Python and cannot share a file. Each copy
sits in a named constant block that points at the others; change them together.

| Rule | Copies |
|---|---|
| Slug pattern and 48-character limit, tag list | `tools/rules.py`, `site/_worker.js`, `site/assets/js/contract.js`, `site/play/config.js` (slug) |
| Upload field limits (title 60, description 280, creator name 40, URLs 200, license 40, concept 600, email 120) and text rules | `site/_worker.js` (`validateMeta`), `tools/submission.py` (`check_meta`), `site/assets/js/contract.js` (`FIELD_LIMITS`), the `maxlength` attributes in `site/upload.html` |
| Upload ROM (32 KiB–2 MiB, power of two, header) and cover (160x144 PNG, 200 KB) | `tools/rules.py` + `tools/submission.py`, `site/_worker.js`, `site/assets/js/contract.js` + `romcheck.js` |
| Nintendo logo bytes | `tools/gbrom.py`, `site/_worker.js`, `site/assets/js/romcheck.js` |
| Voter id format | `tools/rules.py`, `site/_worker.js`, `site/assets/js/contract.js`, `site/play/config.js` |
| Rate limits, queue size, body limits, admin token length | `tools/rules.py`, `site/_worker.js` |
| Stats SQL | `site/_worker.js` only (read by `tools/statsdb.py`) |

The catalog rules (8 MiB ROMs) are deliberately looser than the upload rules (2 MiB).

## Owner tools

| Tool | Job |
|---|---|
| `tools/validate.py` | Check the catalog and its files; exit 1 on any error. |
| `tools/add_game.py` | Add a ROM to the catalog (all checks first, `--dry-run`). |
| `tools/remove_game.py` | Remove a game's entry and folder. |
| `tools/gbrom.py` | Inspect ROM headers. |
| `tools/review.py` | List, show, fetch, approve or reject submissions on any deployment, using `CHROMATIC_HUB_URL` and `CHROMATIC_HUB_ADMIN_TOKEN`. |
| `tools/package.py` | Validate, then write the deploy zip. |
| `tools/serve.py` | Local preview with the whole API. |

Libraries behind them: `catalog.py` (games.json text edits), `rules.py` (the shared limits and
id/day/hash conventions), `files.py` (project paths, atomic writes), `submission.py` (upload
rules), `localapi.py` (the local API), `statsdb.py` (sqlite stats), `pngutil.py` (PNG size,
placeholder covers). Every CLI takes `--site-dir`, prints errors to stderr and exits 0 or 1.

## Local development

`python3 tools/serve.py [--port 8000] [--pending-dir DIR] [--stats-db FILE]` serves `site/` on
127.0.0.1 with `Cache-Control: no-store` and answers `/api/` with `tools/localapi.py`:

| Production | Local |
|---|---|
| `_worker.js` | `localapi.py`: same routes, check order, status and error codes (messages may be worded differently) |
| KV `SUBMISSIONS` | `.local/<id>/record.json`, `rom.gbc`, `cover.png` (`--pending-dir`) |
| D1 `DB` | `.local/stats.sqlite3` (`--stats-db`), running the worker's own SQL |
| secret `ADMIN_TOKEN` | env `CHROMATIC_HUB_ADMIN_TOKEN`, default `dev-token-local-only` |
| KV rate-limit counters | in memory, reset on restart |
| Workers cache for `/api/stats` | none |

`review.py` works against the local server too (`CHROMATIC_HUB_URL=http://127.0.0.1:8000`), and
`fetch` saves into `.local/<id>/`. On localhost the pages also load optional stand-ins from
`site/assets/js/dev/` (for example fake API answers chosen with `?stub=`); they are never deployed.

Tests: `python3 -m unittest discover -s tests -v` for the tools, the local API and the worker's
SQL on sqlite3. The worker's own tests run in a browser: serve the project root
(`python3 -m http.server 8131 --bind 127.0.0.1`) and open
`http://localhost:8131/tests/worker/index.html`; the page title becomes `PASS n/n` or `FAIL k/n`.
They use fakes for KV, D1 (which runs the exported SQL strings) and the Cache API.

## Deploy

1. `python3 tools/package.py` validates the catalog and writes `chromatic-hub-site.zip` at the
   project root: the contents of `site/` at the zip root, sorted, with fixed timestamps. It leaves
   out `.DS_Store`, `__pycache__/` and every `dev/` folder (except a game called `dev`), and refuses
   to package if anything under `site/` looks like local data or a secret (`.local`, `_pending`,
   `.env*`, `record.json`, `*.sqlite3`, `*.sqlite`, `*.db` and their journals).
2. In the Cloudflare dashboard: Workers & Pages → the project → Create deployment → drop the zip.

One-time setup on the Pages project: a KV binding `SUBMISSIONS`, a D1 binding `DB`, a secret
`ADMIN_TOKEN` (16+ characters) and, optionally, `DISCORD_WEBHOOK_URL`; redeploy after changing
bindings. There is no database migration step.
