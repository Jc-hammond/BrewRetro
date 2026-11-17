# Brew Retro architecture

How the system works today. The code is the source of truth; this file says where to look.
The build briefs in [`specs/`](specs/) are history and may be out of date.

The public site is `https://playbrewretro.com`; the admin page is `https://admin.playbrewretro.com/admin/`.
Both are custom domains of one Cloudflare Pages project (`brewretro`, also at `brewretro.pages.dev`).

## The pieces

| Folder | What it is |
|---|---|
| `site/` | Everything that is deployed. Static HTML, CSS and browser-native ES modules (no build step), the catalog, the ROMs, the emulator, and the three Cloudflare files. Everything in it is public except those three, which Cloudflare reads instead of serving. |
| `site/_worker.js` | The whole backend: one plain-JavaScript ES module (Cloudflare Pages "advanced mode"). |
| `site/_routes.json` | Which paths run the worker: `/api/*`, `/admin`, `/admin/*`, the game page (`/game.html`, `/game`) and `/_worker.js`. Everything else is served as a static file without running it. |
| `site/_headers` | Response headers for static files: a one-day `Cache-Control` for `/games/*`, `/cards/*` and `/vendor/*`, and `X-Robots-Tag: noindex` for everything on `admin.playbrewretro.com`. |
| `site/robots.txt` | Crawl everything except `/admin/` and `/api/`; names the sitemap at the public address. |
| `site/manifest.webmanifest` | Home-screen app setup: added to a phone's home screen, the site opens full screen under its own icon. The public pages link it and `assets/img/apple-touch-icon.png`. The PNG icons are drawn by `tools/make_icons.py` (phones cannot use the SVG favicon). There is no service worker, so it needs a connection. The admin page has its own `site/admin/manifest.webmanifest` (scope `/admin/`, a yellow cartridge icon), so it installs as a separate app. |
| `site/admin/` | The admin page, a review desk (`admin/index.html` and its modules): sign in, home overview, the queue, play, publish, reject, reports, bans, the live library (remove a game), feedback. |
| `site/games.json`, `site/games/<slug>/` | The catalog and each game's `<slug>.gbc` and `cover.png`. |
| `site/play/` | The player, `play/index.html`: a handheld-shaped frame around the binjgb emulator. Built to be iframed. |
| `site/assets/` | CSS, the site's JavaScript, the icon and `assets/img/card.png`, the site-wide link-preview card (drawn by `tools/cards.py`). `assets/js/dev/` holds test-only stand-ins that are served locally but never deployed. |
| `site/vendor/binjgb/` | The emulator (binjgb by Ben Smith, MIT), unmodified. |
| `tools/` | The owner's command-line tools: Python 3.9, standard library only. |
| `tests/` | Python `unittest` tests for the tools, and `tests/worker/`, browser tests for `_worker.js`. |
| `docs/` | This file and the historical build briefs. |
| `.local/` | Local development data, created on demand and git-ignored: pending submissions, ROM bans, reports, feedback and the stats database. |

## Request flow

```
browser ── GET /, /play/…, /games/…, /cards/… ─────► Cloudflare Pages static files (site/_headers)
        ├─ /api/… ──────────────────────────────────► _worker.js ──► KV SUBMISSIONS, D1 DB, GitHub, email API
        ├─ /game.html?g=…, /game?g=… ───────────────► _worker.js ──► env.ASSETS (game.html, games.json)
        └─ /admin/… (admin host) ───────────────────► _worker.js ──► env.ASSETS (the admin page's files)
```

On the Workers free plan every request that runs the worker counts against 100,000 a day, so
`site/_routes.json` lets only `/api/*`, the admin page (`/admin`, `/admin/*`), the game page
(`/game.html`, `/game`) and `/_worker.js` reach `_worker.js` (`export default { fetch }` →
`handle()`). Other pages, scripts, the catalog, ROMs, cards and the emulator are static files that
cost nothing. A game page view costs one request (before this it cost none; with the page's own
`api/stats` and, when a game starts, `api/plays`, a view that plays is now three); the player
inside it, `play/index.html?g=…`, stays static, which is why it carries no per-game tags. **Every new worker route must be covered by
an `include` rule in `site/_routes.json`** (at most 100 rules of at most 100 characters;
`tests/test_package.py` checks every path the worker answers). Static caching lives in
`site/_headers`: `/games/*`, `/cards/*` and `/vendor/*` get `Cache-Control: public, max-age=86400`;
`games.json` and the HTML keep Cloudflare's defaults so a deploy shows up at once (the game page,
sent by the worker, is `public, max-age=300`). An update of a game replaces its ROM, cover and card
under the same names, so every link to one carries the build in a query, `?v=` and the first 12 hex
digits of the ROM's SHA-256 (`ASSET_VERSION_LENGTH`): `catalog.js` (`versioned`: the cover, and
`rom.url` for Download and the Codex prompts; `rom.path` stays the plain file), the player
(`play/session.js`, the ROM fetch and the cover), the admin page's covers (`admin/library.js`) and
`og:image` (`gameHead`, `pagemeta.py`). Pages ignores the query when it picks the file, so the
address of a new build is new to every browser and preview cache, while an unchanged game keeps
its address and stays cached. `games.json` is never cached, so the new hash is seen at once.

In the worker, `/_worker.js` is answered with a plain 404, `/admin…` is the admin page (below),
the game page gets its game's tags (below), and any other non-API path that reaches it is passed to
`env.ASSETS.fetch(request)` unchanged.
All site URLs are relative, so the static part also works from a sub-path. The one exception is
`404.html`, which is served at any depth: its links default to the site root, and a small script
re-points them when the site lives under a sub-path.

**The admin host.** With `ADMIN_HOST` set (production: `admin.playbrewretro.com`), `/admin/…`
is served only for requests to that host, with `X-Robots-Tag: noindex`, `frame-ancestors 'none'`
and `Referrer-Policy: no-referrer`; on any other host it is the site's normal 404 page (the
worker asks `env.ASSETS` for a path that does not exist, because Pages redirects `/404.html`).
Without `ADMIN_HOST` (local development) it works on every host. The admin host also serves the
rest of the site; its home page opens the admin page through one line in the inline `<head>`
script of `index.html` (any host name starting `admin.`), so the public `/` never runs the
worker.

**Link previews and search engines.** Crawlers and link previews read the HTML without running
its scripts. The home, About and Upload pages carry static tags in their `<head>`: a canonical
link, Open Graph (`og:title`, `og:description`, `og:type`, `og:url`, `og:image` with its size and
alt text) and `twitter:card` `summary_large_image`, with `og:image` the site-wide card,
`assets/img/card.png` (1200x630). Absolute addresses use `https://playbrewretro.com`
(`PUBLIC_ORIGIN` in `tools/rules.py` and `_worker.js`); about and upload are named as Pages
serves them, `/about` and `/upload`. `game.html` holds the same site-wide tags (without a
canonical) between `<!-- page-meta -->` and `<!-- /page-meta -->`. For `GET`/`HEAD` of
`/game.html?g=<slug>` or `/game?g=<slug>` the worker reads the page from ASSETS (`/game`, then
`/game.html`; Pages redirects the second to the first, so answering `/game.html` itself saves the
visitor that redirect) and `games.json`, each at most once a minute per isolate, and replaces
that block with the game's head (`gameHead`): the title and description game.js would set
(`<title> by <creator> — Brew Retro`), a canonical link to `https://playbrewretro.com/game.html?g=<slug>`,
Open Graph and Twitter tags with `og:image` `cards/<slug>.png?v=<build>` (the version only when the
entry has a SHA-256), and schema.org `VideoGame` JSON-LD (name, description, url, image, author,
platform, genre from the tags, `datePublished` from `addedAt`, `dateModified` from `updatedAt`). Every value is HTML-escaped and the JSON has `< > &` and U+2028/2029 as `\u` escapes.
The answer is `200` with `Cache-Control: public, max-age=300` and the static file's other headers
(without its `ETag`). No game (unknown slug, no `g`, an entry missing a title or creator) or a page
without the block: the page unchanged, `X-Robots-Tag: noindex`. On `ADMIN_HOST`: the game's head
and `X-Robots-Tag: noindex`. If ASSETS has no page, or anything throws, ASSETS answers the request
as it would without the worker; if only `games.json` fails, the page goes out with its site-wide
tags and nothing is cached. Other methods go to ASSETS untouched. `tools/pagemeta.py` is the
Python copy (`tools/serve.py`); both run `tests/page-meta-cases.json`. `game.js` sets the same
title and description and leaves the other tags alone. `robots.txt` and `sitemap.xml` are static;
the admin host serves them too, but they only name public addresses, and `_headers` marks
everything there `noindex`.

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
      "controls": "D-pad moves, A fires, B dashes. Start begins.",
      "creator": { "name": "Nirmal Utwani", "url": "https://…" },
      "tags": ["arcade", "shooter"],
      "addedAt": "2026-11-13",
      "updatedAt": "2026-11-20",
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

Optional: `controls` (the "How to play" line), `updatedAt` (set by publishing a new version),
`creator.url`, `sourceUrl`, `license`, `concept`. Readers ignore unknown fields. New entries go
first; an update replaces its entry in place. The rules are enforced by `tools/validate.py` (source of truth) and run by
`package.py` before every deploy:

- `slug`: `^[a-z0-9]+(-[a-z0-9]+)*$`, at most 48 characters, unique.
- `title` 1–60 characters, `description` 1–280, `license` 1–40, `concept` 1–600, `controls` 1–160
  on one line (no line break or tab); `creator.name` non-empty.
- `creator.url`, `sourceUrl`: `http:` or `https:` URLs.
- `tags`: 1–3 distinct values from `action adventure arcade platformer puzzle racing rpg shooter sports strategy other`.
- `addedAt`: a real date, `YYYY-MM-DD`. `updatedAt`: the same, and not earlier than `addedAt`.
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
| `POST /api/reports` | none | Report a live game: JSON `{ slug, reason, details?, contactEmail?, website }`. `201 { "id" }`. |
| `POST /api/feedback` | none | Feedback about the site itself: JSON `{ kinds?, details, contactEmail?, context?, website }`. `201 { "id" }`. |
| `GET /api/admin/session` | admin | `{ signedIn: true, publishing, publishTarget }`; 401 when not signed in. `publishTarget` says where Approve & publish writes: `"github"` (the worker, when set up), `"site-folder"` (the local API) or null (off); the page words its publish dialog from it. |
| `POST /api/admin/session` | Origin | JSON `{ token }` → `{ signedIn: true, publishing, publishTarget }` and the `brew_admin` cookie. |
| `GET /api/admin/overview` | admin | The admin page's home: `{ pending, oldestPendingAt, reports, feedback, bans, usage: { day, estimate, limit, sampled }, setup: { publishing, publishTarget, email } }`. Counts only, never a secret value. `usage.sampled` is true when the `DB` binding exists; `estimate` is today's (UTC) sampled count, 0 before the first sample, null when not sampled or D1 fails. Costs four KV list operations (the free plan allows 1,000 a day) and one D1 read. The local API answers `sampled: false`, `publishTarget: "site-folder"`, `email: false`. |
| `DELETE /api/admin/session` | Origin | Clears the cookie → `{ signedIn: false }`. |
| `GET /api/admin/submissions` | admin | Pending summaries `{ submissions: [{ id, title, creatorName, receivedAt, sizeBytes, sha256, flags, updates }] }` (`flags` is a count; `updates` the slug of the live game it is a new version of, else null), oldest first. |
| `GET /api/admin/submissions/<id>` | admin | The full stored record (includes the private contact email). |
| `GET /api/admin/submissions/<id>/rom` | admin | ROM bytes, `application/octet-stream`, `attachment; filename="<id>.gbc"`. |
| `GET /api/admin/submissions/<id>/cover` | admin | Cover bytes, `image/png`. |
| `DELETE /api/admin/submissions/<id>` | admin | Remove a submission and its keys. `200 { "deleted": true }`. |
| `POST /api/admin/submissions/<id>/publish` | admin | Optional JSON `{ slug?, addedAt? }` → one commit on GitHub, then the submission is deleted. For a record that `updates` a live game: `{ updatedAt?, asNew? }` → one commit that replaces that game (see "Updating"); `asNew: true` publishes it as a new game instead. `200 { published: true, slug, commit, alreadyPublished, updated }`. |
| `DELETE /api/admin/games/<slug>` | admin | Optional JSON `{ ban?, reason? }` → one commit on GitHub that takes a live game out (its entry and its `site/games/<slug>/` files), then, with `ban: true`, its ROM is banned. `200 { removed: true, slug, title, commit, banned }`. |
| `GET /api/admin/bans` | admin | `{ bans: [{ sha256, at, reason }] }` (`reason` null when none), oldest first. |
| `POST /api/admin/bans` | admin | JSON `{ sha256, reason? }` (reason at most 200 characters) → `{ "banned": true }`; banning again overwrites. |
| `DELETE /api/admin/bans/<sha256>` | admin | Lift a ban → `{ "deleted": true }`; 404 when absent. |
| `GET /api/admin/reports` | admin | `{ reports: [{ id, slug, reason, receivedAt }] }`, oldest first, from KV metadata. |
| `GET /api/admin/reports/<id>` | admin | The full report (includes the private contact email). |
| `DELETE /api/admin/reports/<id>` | admin | Dismiss a report → `{ "deleted": true }`. |
| `GET /api/admin/feedback` | admin | `{ feedback: [<item>] }`: every stored item in full (as below, email included), oldest first. One KV list plus one read per item (at most 100). |
| `GET /api/admin/feedback/<id>` | admin | One item: `{ id, receivedAt, kinds, details, contactEmail?, context? }`. |
| `DELETE /api/admin/feedback/<id>` | admin | Done with it → `{ "deleted": true }`. |
| `GET /api/stats` | none | `{ games: { <slug>: { plays, plays7d, likes } }, generatedAt }`, `Cache-Control: public, max-age=60`, cached in the Workers cache keyed without the query string. Games with no activity are absent. |
| `POST /api/plays` | none | `{ slug, voter }` → `{ counted }`: at most one play per voter per game per UTC day. |
| `POST /api/likes` | none | `{ slug, voter, liked }` → `{ liked, likes }`: idempotent. |

Other `/api/` paths: 404 `not_found`. Wrong method: 405 `method_not_allowed` with `Allow`.
Unexpected failures: 500 `internal` with a generic message (details go to the log).

**Submissions**, checked in this order: `Content-Length` missing or over 3 MiB → 413 `too_large`
(body not read); `SUBMISSIONS` unbound → 503 `storage_unavailable`; 10 accepted submissions per
client per UTC day → 429 `rate_limited` (a signed-in admin's `POST /api/admin/submissions` is the
same upload without this limit or its counter; the upload page retries there after a 429); unparsable multipart → 400 `invalid_field`; honeypot
filled → a fake 201 (nothing stored or counted); `meta` fields, one at a time in form order, each
with the text rules below → 400 `invalid_field` or `content_rejected` with the field (the first,
`updates`, optional, must have the slug shape); an `updates` slug not in the live `games.json` →
400 `invalid_field`, field `updates` (a catalog that cannot be read lets it through, as the
duplicate check does; publishing checks again); ROM → 400
`invalid_rom`; a blocked word in the ROM's header title → 400 `content_rejected`, field `rom`; ROM
SHA-256 banned → 403 `rom_banned`; cover → 400 `invalid_cover`; ROM already pending or in the live
catalog → 409 `duplicate`; 100 pending → 503 `queue_full`. Then it stores, counts the client,
and tells the owner (Discord and email, see "Telling the owner"). Ids are `<Date.now() in base 36>-<8 random hex>`.

**Text rules** (`title`, `description`, `controls`, `creatorName`, `license`, `concept`, after NFC and
trimming): invisible or deceptive characters (`\p{Cf}` except U+200D right after an
`\p{Extended_Pictographic}` character, `\p{Co}`, three combining marks in a row) → 400
`invalid_field`; `creatorUrl` and `sourceUrl` must be `https:` without credentials → 400
`invalid_field`; a blocked term → 400 `content_rejected` with the field and a fixed message that
never repeats the text. Accepted submissions may carry `flags` (see the record below): `language`
(a flag-tier term in any text field or the ROM title), `commercial_title` (title or ROM title),
`contact_info` (an email address or 9+ digit phone number in `description`, `controls` or `concept`), `link`
(a host that is an IP address, punycode or non-ASCII, or a known link shortener).

**Word matching** (blocked, flagged and commercial lists alike): a copy of the text is NFKD-
normalised, combining marks are dropped, it is lowercased and look-alikes are mapped
(`0→o 1→i 3→e 4→a 5→s 7→t @→a $→s`, and `!→i` only when a letter or look-alike follows it), then split into
letter-only tokens; runs of single-letter tokens are joined ("f u n" → "fun") and runs of the same
letter collapsed ("cooool" → "col"). A term matches whole tokens only, optionally with one suffix
(`s es ed er ers ing`, compared after collapsing); multi-word terms match consecutive tokens. The
lists are stored already in that normal form, so `"rapper"` and `"rape"`+`er` collapse to the same
token, which is why some severe words sit in the flag tier.
Collapsing also makes a few ordinary words equal a term. `ALLOWED_SPELLINGS` (in the same block)
names the ones kept: a word written plainly, with no look-alikes and not spelled out letter by
letter, in exactly one of those spellings matches nothing ("Niger" passes); any other way of
writing it is still matched.

**Reports**: body over 2 KB (by `Content-Length` or by the bytes read) → 413 `too_large`; wrong
content type, not a JSON object, or an unknown field → 400 `invalid_field`; `SUBMISSIONS` unbound →
503 `storage_unavailable`; 5 stored reports per client per UTC day → 429 `rate_limited`; `website`
non-empty → a fake 201; then `slug` (required text; wrong shape → 404 `unknown_game`), `reason`
(`broken`, `not_original`, `offensive`, `other`), `details` (0–500 characters, at least 10 unless
`broken`, the invisible-character rule but not the word lists), `contactEmail` (optional, as for
submissions) → 400 `invalid_field`; a slug not in `games.json` → 404 `unknown_game`; 200 open
reports → 503 `queue_full`. Then it stores, counts and tells the owner: never with the details
or the email.

**Feedback** (about the site itself; one game's problems are reports), in the same order as
reports: body over 8 KB (by `Content-Length` or by the bytes read; room for 2,000 characters of
any script) → 413 `too_large`; wrong content type, not a JSON object, or an unknown field → 400
`invalid_field`; `SUBMISSIONS` unbound → 503 `storage_unavailable`; 5 stored per client per UTC
day (its own counter, `rlf:`) → 429 `rate_limited`; `website` non-empty → a fake 201; then
`kinds` (optional; a list of at most 4 of `bug`, `feature`, `game`, `other`, stored once each in
that order, `[]` when absent), `details` (required, 1–2,000 characters after trimming, line breaks
allowed, the invisible-character rule but not the word lists, as reports), `contactEmail`
(optional, as for reports) and `context` (optional; only `page`: the path and query, starting
`/`, printable ASCII without `#`, at most 300 characters; `userAgent`: text of at most 400, the
invisible-character rule; `viewport`: `<width>x<height>`; `standalone`: a boolean; every problem
is reported on the field `context`, and one with nothing in it is left out) → 400 `invalid_field`;
100 waiting → 503 `queue_full`. Then it stores (`fb:<id>`), counts and tells the owner the topics
only: never the words or the email. That is two KV writes per stored item, like a report: the
counter keeps a refusal to one KV read, where a limit counted by listing would spend the 1,000
daily list operations on every refused request.

**Admin** routes accept either `Authorization: Bearer <ADMIN_TOKEN>` (as `review.py` sends it,
on any host) or the admin page's sign-in cookie, checked in this order: method (405), then
`ADMIN_TOKEN` configured and at least 16 characters (else 503 `admin_disabled`), then the
credentials, then storage, then the id. A present `Authorization` header decides alone: compared
in constant time, wrong or malformed → 401 `unauthorized` even with a good cookie. Without one,
the `brew_admin` cookie must be valid and, when `ADMIN_HOST` is set, the request must be to that
host (else 401). A request carried by the cookie that is not GET or HEAD must also send an
`Origin` equal to its own origin (scheme, host and port), else 403 `bad_origin`. Ids must match
`^[a-z0-9]{6,12}-[0-9a-f]{8}$` before any storage access (else 404).

**Sign-in** (`/api/admin/session`): off `ADMIN_HOST` (when set) every method is 404 `not_found`.
POST and DELETE need the page's own `Origin` (403 `bad_origin`). POST takes JSON `{ token }`
(at most 1 KB, no other field); a wrong token is 401 `unauthorized` with the fixed message "That
is not the admin token." (never the token, no delay). Success sets
`brew_admin=<expiry ms>.<hex HMAC-SHA256(key ADMIN_TOKEN, "brew-retro admin session v1:<expiry ms>")>;
Path=/api/admin; Max-Age=604800; HttpOnly; Secure; SameSite=Strict` (no `Secure` only for plain
`http://` to `localhost`, `127.0.0.1` or `[::1]`). A cookie is valid until its expiry, if that is
no more than 7 days ahead, and only while `ADMIN_TOKEN` is unchanged: rotating the token signs
everyone out. The page never sees the token after sign-in: the cookie is HttpOnly and the token is
never kept in `localStorage` or `sessionStorage`.

**Publishing** (`POST /api/admin/submissions/<id>/publish`) writes exactly what
`review.py approve` (that is, `add_game.py`) writes: `site/games/<slug>/<slug>.gbc`,
`site/games/<slug>/cover.png`, and the entry inserted first in `site/games.json` as a text edit
(`tools/catalog.py`'s format: 2-space nesting, `creator` and `tags` on one line, every other byte
unchanged, checked by parsing the result). Checks, in order: `GITHUB_TOKEN` and a well-formed
`GITHUB_REPO` (else 503 `publish_disabled`, no GitHub call); the body (at most 1 KB, only `slug`
and `addedAt`; an empty POST is `{}`): `slug` of the slug shape, `addedAt` a real `YYYY-MM-DD`
(default: today in UTC; the admin page sends the reviewer's local date, as `review.py` uses) →
400 `invalid_field`; the submission's keys (404); the ROM matches the record's size and SHA-256,
and the ROM, cover and text pass the upload rules again without the word lists, as `review.py`
does → 422 `invalid_submission`; a slug made from the title (`add_game.slugify`) when none is
given, 400 `invalid_field` (field `slug`) when none can be made. Then, through the GitHub REST
API (`User-Agent: brew-retro-admin`, `Authorization: Bearer GITHUB_TOKEN`): read
`refs/heads/<GITHUB_BRANCH>`, its commit and tree, and `site/games.json` **from that commit** (not
`env.ASSETS`, which can be older). If the catalog already lists this ROM's SHA-256, a previous
publish committed but did not finish: the submission is deleted and the answer is
`alreadyPublished: true` with that entry's slug, nothing committed. A slug already in the catalog
or a `site/games/<slug>/` folder in the tree → 409 `slug_taken` (field `slug`). Then two base64
blobs (native `Uint8Array#toBase64`, or chunked `btoa`), one tree on the base tree, one commit
(`Add <title> by <creator>` plus a line naming the admin page and submission id), and the branch
moved **without force**. If the branch moved meanwhile (GitHub 409/422) → 409 `publish_conflict`,
nothing changed, press again. GitHub 401/403/404, other errors and network failures → 502
`publish_failed` with a message naming what to check (`GITHUB_TOKEN`, its Contents access,
`GITHUB_REPO`/`GITHUB_BRANCH`), never the token or GitHub's own text. A `games.json` that cannot
be parsed or edited safely → 502 `publish_failed`. Only after the branch has moved is the
submission deleted from KV, as `review.py approve` does; Cloudflare then builds and deploys the
commit like any push. `tests/admin-cases.json` holds submission records with the exact
`games.json` text and files they must produce; the worker tests (through a fake GitHub) and the
Python tests (`add_game.py` and the local API) both run them, and the resulting catalogs pass
`validate.py`.

**Updating** (the same route, for a record whose `updates` names a live game) is how a creator ships
a new build without losing the game's plays and likes, which D1 keys by slug. There are no
accounts: the owner reviews every update exactly like a new game, and that review is the only
gate. The record decides, so neither the admin page nor `review.py` can publish an update as a new
game by accident: the body is `{ updatedAt? }` (a real date, default today in UTC; the admin page
sends the reviewer's local date), and `slug` or `addedAt` in it is 400 `invalid_field` (an update
keeps both); `asNew: true` publishes it as an ordinary new game instead (the way out when the game
has gone). `updatedAt` on a new game is 400. After the same checks and reads as publishing: a
catalog that already lists this ROM's SHA-256 means the update landed and only the clean-up
failed, so the submission is deleted and the answer is `alreadyPublished: true` (no double apply);
the slug not in `games.json` at the branch head → 404 `unknown_game`, field `updates`, nothing
committed, the submission kept; `updatedAt` before the entry's `addedAt` → 400. Then one commit
(`Update <title> by <creator>`): new blobs for `site/games/<slug>/<slug>.gbc` and `cover.png` over
the old ones, `games.json` with the entry replaced in place (`catalog.py` `replace_entry`, ported as
`replaceEntry`: the house format at the same indent, every other byte unchanged, checked by parsing)
by the submission's fields, keeping `slug` and `addedAt` and setting `updatedAt`; and, should the old
entry have pointed at a ROM or cover under another name inside that folder, that file deleted in the
same tree (the folder is listed at the commit first). The branch moves without force (409
`publish_conflict`, "press Publish update again"), failures are 502 `publish_failed` worded for an
update, and the submission is deleted only after the branch moved. Fields the new version leaves
empty are dropped from the entry, which is why the upload form fills the empty ones from the live
game. `200 { published: true, slug, commit, alreadyPublished: false, updated: true }`; a new game
answers `updated: false`. `tests/admin-cases.json` `updates` holds updates with the exact text they
leave; the worker tests (`tests/worker/update.test.js`) and the Python tests (`add_game.plan_update`
and the local API) run them. A banned ROM stays banned (the upload refuses it, update or not), an
identical ROM is still `duplicate`, and removing a game is unchanged.

**Removing** (`DELETE /api/admin/games/<slug>`) writes exactly what `remove_game.py <slug> --yes`
writes: the entry taken out of `site/games.json` as a text edit (`catalog.py` `remove_entry`, ported
as `removeEntry`, every other byte unchanged, checked by parsing the result) and every file under
`site/games/<slug>/` deleted. Checks, in order: the admin checks (method, token, storage); the slug
of the slug shape (else 400 `invalid_field`, field `slug`, no GitHub call); `GITHUB_TOKEN` and a
well-formed `GITHUB_REPO` (else 503 `publish_disabled`); the body (at most 1 KB, only `ban`, a
boolean, and `reason`, as for bans; an empty DELETE is `{}`) → 400 `invalid_field`. Then through
the same GitHub calls as publishing: the branch, its commit and tree, `site/games.json` **from that
commit**; a slug not in it → 404 `unknown_game` (so a retry after a removal that landed commits
nothing); the folder listed at that commit (subfolders too; none is fine); one tree on the base tree
with the new `games.json` and `sha: null` for each file; one commit (`Remove <title> by <creator>`
plus a line naming the admin page); the branch moved **without force** (409 `publish_conflict` if
it moved, nothing removed). Failures and an uneditable catalog are 502 `publish_failed`, as for
publishing. Only after the branch has moved, and only with `ban: true` and a well-formed `sha256` in
the entry, is the ROM banned (`ban:<sha256>`, as `POST /api/admin/bans`); a ban that fails then is
logged and answered `banned: false`, the game stays removed. Play counts and likes in D1 are kept:
the public pages show only catalog games, and publishing the game again under the same URL name
brings them back. `tests/admin-cases.json` holds removals with the exact `games.json` text they
leave; the worker tests and the Python tests (`catalog.py`, `remove_game.py` and the local API) run
them.

**Telling the owner.** `notifyOwner()` in the worker is the one place that decides what is sent,
always in `ctx.waitUntil` (a failure is logged, never fails the request):

| Event | Discord (`DISCORD_WEBHOOK_URL`) | Email (when configured) |
|---|---|---|
| New submission | `New Brew Retro submission: <title> by <creator> (<KB> KB), id <id>`, mentions suppressed | Title, creator, ROM size, the flags with their notes, and a link to `#submission/<id>` on the admin page |
| New report | `New Brew Retro report: <slug> (<reason>), id <id>` | The game, the reason and a link to `#reports/<id>`; never the details or the reporter's email |
| New feedback | `New Brew Retro feedback (<topics in words, or "no topic picked">), id <id>` | The topics and a link to `#feedback`; never the words, the page details or the sender's email |
| Request estimate crosses 50%, 80% or 100% | (none) | What is happening, what stops at 100% (play counts, likes, uploads, reports, feedback, the admin page) and what keeps working (every page and game), when it resets (00:00 UTC), and that Workers Paid removes the limit |

Email is on only when `EMAIL_API_TOKEN`, `EMAIL_API_URL` (https), `ALERT_EMAIL_TO` and
`ALERT_EMAIL_FROM` are all set; otherwise no email is sent (the usage sampling still runs, for the
admin page's meter). It is
`POST EMAIL_API_URL` with `Authorization: Bearer EMAIL_API_TOKEN` and JSON
`{ from, to, subject, text, html }`; any 2xx counts as sent. Both providers we expect accept that
shape: Resend (`https://api.resend.com/emails`) and Cloudflare Email Service
(`https://api.cloudflare.com/client/v4/accounts/<account id>/email/sending/send`, a paid
feature). Links use `https://<ADMIN_HOST>/admin/`, or this deployment's `/admin/` without it.
Submitted text is HTML-escaped and the subject kept to one line. At most 30 submission, report and
feedback emails go out per UTC day; usage alerts have 3 more slots of their own, so a flood cannot hide
them. The count lives in D1, so without `DB` no email is sent.

**Request estimate and usage alerts.** Whenever `DB` is bound, each invocation of the worker draws
a random number; one in 20 adds 20 to today's (UTC) row in `usage_days` (one D1 write per 20
requests). The admin page's home shows it as a meter (`GET /api/admin/overview`). Only while email
is on: when the new estimate reaches the highest of 50%, 80%, 100% of `DAILY_REQUEST_LIMIT` (100,000) that is above
the row's `alerted`, a conditional update raises `alerted`, and only the request whose update
changed the row sends the email: never more than one per threshold per day, one email when a
jump passes two thresholds. Without email nothing is marked as alerted, so alerts still work if
email is set up later that day. The estimate is good to a few percent at these volumes.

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
| `sub:<id>` | Record JSON; KV metadata holds the list summary `{ title, creatorName, receivedAt, sizeBytes, sha256, flags, updates? }` (`flags` a count, `updates` only for a new version of a live game). Written last. |
| `rom:<id>`, `cover:<id>` | ROM and cover bytes. |
| `sha:<sha256>` | `<id>`: the pending-duplicate index. |
| `ban:<sha256>` | `{ at, reason? }` as both value and metadata: a ROM that may not be submitted again. |
| `rep:<id>` | A report `{ id, receivedAt, slug, reason, details, contactEmail? }`; metadata `{ slug, reason, receivedAt }`. |
| `fb:<id>` | Feedback `{ id, receivedAt, kinds, details, contactEmail?, context? { page?, userAgent?, viewport?, standalone? } }`; metadata `{ kinds, receivedAt }`. |
| `rl:<YYYY-MM-DD>:<sha256(ip + day)>` | Accepted submissions that day; 2-day TTL. |
| `rlr:<YYYY-MM-DD>:<sha256(ip + day)>` | Stored reports that day; 2-day TTL. |
| `rlf:<YYYY-MM-DD>:<sha256(ip + day)>` | Stored feedback that day; 2-day TTL. |

The record: `id, receivedAt, updates?, title, description, controls?, creator { name, url? }, tags,
sourceUrl?, license?, concept?, verifiedOnChromatic, contactEmail, rom { sizeBytes, sha256, cgb,
headerTitle }, cover { sizeBytes }, flags?`, where `updates` is the slug of the live game it is a
new version of, where `flags` (omitted when empty) is a list of
`{ type, field, note }` in field order, the ROM title (`field: "rom"`) last. The contact email is
never published; `review.py approve` does not copy it into `site/`.

**D1 database `DB`** (play counts and likes). The worker creates the tables itself on first use.
Every SQL statement lives between `/* SQL:BEGIN */` and `/* SQL:END */` in `_worker.js`;
`tools/statsdb.py` reads that block and runs the same statements on sqlite3.

| Table | Rows |
|---|---|
| `play_days (slug, day, count)` | Daily play totals per game. Kept forever. |
| `play_marks (slug, voter, day, req)` | One row per voter per game per day, so a play counts once. |
| `likes (slug, voter)` | One row per like. |
| `rate_limits (day, key, kind, count)` | Per-client daily counters, `kind` `play` or `like`. |
| `usage_days (day, requests, alerted, emails)` | Per UTC day: the sampled request estimate, the highest usage threshold already emailed (0, 50, 80, 100), and owner emails sent. Kept forever (one small row a day). |

`play_marks` and `rate_limits` rows older than 2 days are pruned at most once an hour per isolate.

**Browser storage** (same origin; every access guarded). The keys are defined in
`site/assets/js/contract.js` and `site/play/config.js` (the admin page's one in `site/admin/library.js`):

| Key | Where | Value |
|---|---|---|
| `brew-retro:voter` | localStorage | Anonymous voter id: 16 random bytes as hex. In-memory when storage is blocked. |
| `brew-retro:likes` | localStorage | JSON array of liked slugs. |
| `brew-retro:shell` | localStorage | Shell colour id: `wave` (default), `inferno`, `leaf`, `bubblegum`, `volt`, `midnight`. Also the site's accent; changes spread by `storage` events. |
| `brew-retro-upload-draft` | sessionStorage | The upload form's text fields, tags and "played on a Chromatic" tick, so a reload loses nothing. |
| `brew-retro-admin:removed` | sessionStorage | The admin page only (`site/admin/library.js`): `{ <slug>: <ms> }` for games removed from this tab in the last 10 minutes, left out while the deployed `games.json` catches up. |
| `brew-retro-admin:gone` | sessionStorage | The admin page only (`site/admin/gone.js`): `{ "<kind>:<id>": <ms> }` for submissions, reports, feedback and bans deleted from this tab in the last 2 minutes, left out of lists and counts while KV's listings catch up. |
| IndexedDB `brew-retro-player`, store `saves` | IndexedDB | Battery saves keyed by ROM sha256, with `brew-retro-save:<sha256>` in localStorage as the fallback. |

## Pages and the player

| URL | What |
|---|---|
| `index.html?q=&tag=&sort=` | The library; `sort` is `new` (default), `plays`, `trending` (plays in the last 7 days), `likes` or `az`. |
| `game.html?g=<slug>` (also `/game?g=<slug>`) | A game page: player, the creator's "How to play" line under it (when the game has one), Download, Install/Try/Remix prompts for Codex, share and embed, play count and Like, and the details (with "Updated <date>" when the entry has `updatedAt`). Sent by the worker with the game's own `<head>` (see "Link previews and search engines"). |
| `upload.html` | Submit a game in four steps shown as LEDs (insert the ROM, play it and print a cover, write the label, send), with a live cartridge preview. The label step starts with "This is a new version of a game already on Brew Retro": ticked, it asks which game (the live catalog by title; sent as `updates`) and fills the empty fields from it. An optional "How to play" line sits under the description. |
| `about.html`, `404.html` | About and rules; not found. |
| `sitemap.xml`, `robots.txt` | Made at build time (`package.py`): the home page (lastmod: the newest `updatedAt` or `addedAt`), `/about`, `/upload` and one `game.html?g=<slug>` per game (lastmod: its `updatedAt`, else its `addedAt`); robots.txt is a static file pointing at it. |
| `cards/<slug>.png` | A game's link-preview card, made at build time (1200x630). |
| any page's footer | **Feedback** (`assets/js/feedback.js`, loaded on the first press by `site.js`): the feedback form in a `<dialog>`. `index.html#feedback` opens it on load (the 404 page links there, as it carries none of the site's scripts) and takes the `#feedback` off the address. |
| `play/index.html?g=<slug>` | The player, also the public embed URL. |
| `admin/` (on `ADMIN_HOST`) | The admin page, `noindex`. Views by hash: `#home` (default), `#submissions` (the queue), `#review` (the oldest waiting game), `#submission/<id>` (the review desk), `#reports`, `#reports/<id>`, `#bans`, `#library`, `#feedback`. |

**The admin page** is a review desk for one owner (`site/admin/`, `admin.css` over `site.css`;
`admin.js` routes by hash and names every module). On load it asks `GET api/admin/session` and
shows either the sign-in door (`signin.js`: one password field, `autocomplete="current-password"`,
beside a small handheld whose screen says what is happening) or the desk. A 401 on any call shows
the door again with a note, and signing in returns to the same view.

- **Home** (`home.js`, `GET api/admin/overview`): today's date and the next step (Start reviewing,
  Open reports or Read feedback; nothing waiting: an all-clear line), four tiles with LCD counts and
  an LED lit when they need you (games waiting with when the oldest was sent, open reports,
  feedback to read, banned ROMs; one row on wide screens, two by two on tablets),
  today's request meter (twenty LED segments; amber past 80%) and setup (publishing, email alerts:
  an LED for on or off and one sentence on what it does or how to switch it on).
- **Queue** (`queue.js`): waiting games as the library's cartridges (cover pixelated, title,
  creator), oldest first, with when each was sent, an "Update" mark for a new version of a live
  game and, only when flagged, a flag count.
- **Review desk** (`desk.js`, `decide.js`, `player.js`): one game at a time. The handheld
  (`play/index.html?local=1`) is on the page from the start; the ROM is fetched from
  `api/admin/submissions/<id>/rom` and posted with `load-rom`, and the player waits for its Play
  button, so nothing starts or sounds by itself (a pending ROM never has a public address). Beside
  it: flags in words at the top, each jumping to its field, which is marked where it appears; then
  the fact sheet: what players see (a cartridge preview, the URL name in a box that shows the whole
  public address, with collisions with the live `../games.json` explained in place, every public
  field), what only the owner sees (contact email, id), the ROM (header title, size, colour,
  SHA-256) and review.py's checklist. An update says so under the byline ("Update · A new version
  of “<title>”, which is live", linking the live page), puts a "What changes" sheet first (every
  public field that differs from the live entry, now and new, the ROM's size and hash, then the
  unchanged ones in one line, then both covers side by side), shows the kept address in place of the
  URL name, and its primary button is **Publish update** (its dialog says what is replaced and that
  the address, date added, plays and likes stay). If the game has left the library (or the server
  says so on publishing) the desk says so and offers Approve & publish as a new game, URL name and
  all (`asNew`). A sticky decision bar holds **Reject** and **Reject & ban**
  on the left and **Approve & publish** (primary) on the right, in one row wherever it fits and
  two on phones; the buttons carry no descriptions or key caps (the keys are in the `?` list and
  the tooltips). Each asks in a dialog first, and the dialog is where the consequence is said (for
  publishing, worded from `publishTarget`). **Reject & ban** bans first, then deletes, as
  `review.py reject --ban`; its dialog offers a note for Bans, prefilled with the title and
  creator. After a decision the desk opens the next
  waiting game (the one that was after it, else the oldest) and the toast says what happened and
  how many are left; an empty queue shows the all-clear.
- **Reports** (`reports.js`): cards with the game's cover and title from the live catalog, the
  reason as a word badge and when; one report shows the reason badge, the details, the private
  email, Open the live game, Remove game (the Library's dialog) and Dismiss. With publishing off,
  Remove game is replaced by the exact steps to take a game down (`tools/remove_game.py`, ban, push).
- **Bans** (`bans.js`): what was banned (the note kept with it, the live game it matches, or the
  start of its hash), when, the full hash on demand, and Unban.
- **Library** (`games.js`): the live games from `../games.json` as the queue's cartridges, newest
  first, each with its URL name (a link to its public page) and **Remove**. Remove asks in the
  dialog what happens (it leaves the library in about a minute; its files can stay cached for up to
  a day; plays and likes are kept; only publishing it again brings it back), with an unticked box to
  ban the ROM as well and a note for Bans prefilled as Reject & ban's. The deployed `games.json`
  lags a commit, so `library.js` remembers games removed from this tab for 10 minutes
  (sessionStorage) and leaves them out of every view, and publishing a URL name again forgets it.
  With publishing off, Remove looks disabled, says why in its tooltip, and names the
  `remove_game.py` command when pressed, as Approve & publish does.
- **Feedback** (`feedback.js`): every piece waiting, oldest first, each whole on its card (one
  `GET api/admin/feedback`, no request per card): the topics as tags, when, the words, the page (a
  link to it on the public site), the browser in words ("Safari 18 on iPhone", the full string a
  click away), the window size and whether it ran as an installed app, and the email as a reply
  link. **Done** asks first, deletes it and takes the card away without loading the list again.

Keyboard (`keys.js`, listed in the `?` dialog): `1`–`6` switch tabs (Home, Queue, Reports, Bans, Library, Feedback); on the desk `J`/`K` next and
previous, `P` gives the keyboard to the game, `U` the URL name, `A` approve, `R` reject, `B` reject
and ban; on a report `O` opens the live game and `D` dismisses. They never fire while typing, with
a modifier held or while a dialog is open, and the actions still confirm. Every submitted text goes
in with `textContent`; links are made only for `https:` addresses, opened without a referrer. Each
view starts with a placeholder in its final shape (no layout shift), and a slower answer for a view
that was left never paints over the current one. Times are written one way everywhere ("sent
3 hours ago", the exact time as the tooltip), and each fact is shown once, where it is needed. The public site's address is the admin host
without `admin.` (`slug.js`), or the same origin elsewhere.

Player URL parameters (`site/play/config.js`): `g=<slug>` plays a catalog game; `local=1`
(without `g`) waits for a ROM from the parent frame and saves or counts nothing; `ui=device` or
`ui=screen` forces the layout (otherwise device when width / height ≤ 0.8); `debug` exposes
read-only diagnostics.

Player messages (`site/play/parent.js`). To `window.parent`, target origin `*`:
`{ source: "brew-retro-player", type, slug }` with `type` `ready`, `started` (once per page
load), `paused`, `resumed`, or `error` (plus `code`: `no-game`, `unknown-game`, `catalog`, `rom`,
`wasm`, `emulator`, and `message`); and `{ source, type: "shell", shell }` when the visitor picks
a colour. From a same-origin parent only, `{ target: "brew-retro-player", type, … }`:
`load-rom` with `rom` (ArrayBuffer) and `title`, and `capture`, answered with
`{ source, type: "capture", png }` or `{ source, type: "error", code: "not-running" }`; and
`page-fullscreen` with `on` (boolean), by which the page says it can fill its window with the
player and whether it does now. The player's fullscreen button then sends
`{ source, type: "toggle-page-fullscreen", on }` to that same-origin parent, and asks for the
browser's own fullscreen on top where there is one; a browser that refuses, or has none (iPhone),
still gets the filled window (`site/play/fullscreen.js`; the game page answers in
`site/assets/js/game.js` with `.device.is-full`).

## Validation limits and their copies

Some rules are needed in the browser, the worker and Python and cannot share a file. Each copy
sits in a named constant block that points at the others; change them together.

| Rule | Copies |
|---|---|
| Slug pattern and 48-character limit, tag list | `tools/rules.py`, `site/_worker.js`, `site/assets/js/contract.js`, `site/play/config.js` (slug) |
| Upload field limits (title 60, description 280, how to play 160, creator name 40, URLs 200, license 40, concept 600, email 120) and text rules | `site/_worker.js` (`validateMeta`, `CONTROLS_MAX`), `tools/submission.py` (`check_meta`), `tools/rules.py` (`CONTROLS_MAX`, also the catalog rule in `validate.py`), `site/assets/js/contract.js` (`FIELD_LIMITS`), the `maxlength` attributes in `site/upload.html`; `tests/test_localapi.py` checks the 160 agrees |
| Upload ROM (32 KiB–2 MiB, power of two, header) and cover (160x144 PNG, 200 KB) | `tools/rules.py` + `tools/submission.py`, `site/_worker.js`, `site/assets/js/contract.js` + `romcheck.js` |
| Nintendo logo bytes | `tools/gbrom.py`, `site/_worker.js`, `site/assets/js/romcheck.js` |
| Voter id format | `tools/rules.py`, `site/_worker.js`, `site/assets/js/contract.js`, `site/play/config.js` |
| Rate limits, queue size, body limits, admin token length | `tools/rules.py`, `site/_worker.js` |
| Stats SQL | `site/_worker.js` only (read by `tools/statsdb.py`) |
| Moderation word lists (blocked, flagged, commercial, allowed spellings) | `site/_worker.js` only, between `/* MODERATION:BEGIN */` and `/* MODERATION:END */` (read by `tools/moderation.py`); never in browser code |
| Word matcher, invisible-character rule, flag notes | `site/_worker.js` ("Moderation" section), `tools/moderation.py`; both run `tests/moderation-cases.json`. The invisible-character and https rules are also mirrored in the upload page |
| Look-alikes, suffixes, link shorteners, report and ban limits | `site/_worker.js` (constants), `tools/rules.py` |
| Feedback topics and limits (body 8 KB, details 2,000, page 300, browser 400, 5 a day, 100 waiting) | `site/_worker.js` (constants), `tools/rules.py`, `site/assets/js/contract.js` (topics and the form's limits); `tests/test_feedback.py` checks they agree |
| Admin session (cookie name, HMAC label, 7 days, body limits) | `site/_worker.js` (constants), `tools/rules.py`; `tests/admin-cases.json` holds a cookie value both check |
| Publishing: slug rule, entry fields and order, the `games.json` text edit, re-checking the record | `tools/add_game.py` + `tools/catalog.py` + `submission.record_meta` (source of truth), `site/_worker.js` ("POST …/publish" section), `tools/localapi.py`; all run `tests/admin-cases.json`. The admin page's live URL name (`site/admin/slug.js` `slugify`) is checked against the worker's in `tests/worker/publish.test.js` |
| Updating: the entry kept and replaced, the in-place text edit, which old files go, the body rules | `tools/add_game.py` (`plan_update`, `apply_update`) + `tools/catalog.py` (`replace_entry`) (source of truth), `site/_worker.js` (`publishUpdate`, `replaceEntry`), `tools/localapi.py` (`_publish_update`); all run the `updates` in `tests/admin-cases.json` |
| The asset version (`?v=` + 12 hex of the ROM's SHA-256) | `tools/rules.py` (`ASSET_VERSION_LENGTH`, `asset_version`), `site/_worker.js` (`assetVersion`), `site/assets/js/contract.js` + `catalog.js` (`versioned`), `site/play/config.js` + `session.js`, `site/admin/library.js`; `tests/test_pagemeta.py` checks the lengths agree |
| Removing: the `games.json` text edit and which files go | `tools/catalog.py` `remove_entry` + `tools/remove_game.py` (source of truth), `site/_worker.js` (`removeEntry`, "DELETE /api/admin/games" section), `tools/localapi.py`; all run the `removals` in `tests/admin-cases.json` |
| The daily request limit (100,000) behind the meter and alerts | `site/_worker.js` (`DAILY_REQUEST_LIMIT`), `tools/rules.py`; `tests/test_localapi.py` checks they agree |
| The public address (`https://playbrewretro.com`) | `tools/rules.py` (`PUBLIC_ORIGIN`), `site/_worker.js` (`PUBLIC_ORIGIN`), the static tags in `site/index.html`, `about.html`, `upload.html`, `game.html`, `site/robots.txt`, and the admin host in `site/_headers`; `tests/test_pagemeta.py` checks them |
| The game page's head (markers, tags, JSON-LD, escaping, card size) | `site/_worker.js` ("Game page previews"), `tools/pagemeta.py`; both run `tests/page-meta-cases.json` |
| Cartridge colour from a cover, the wordmark, the shell colours | `site/assets/js/cart-tint.js`, the header SVG and `site/assets/js/contract.js` (sources), `tools/cards.py` (copies, for the cards) |

The catalog rules (8 MiB ROMs, `http:` links) are deliberately looser than the upload rules (2 MiB, `https:` only).

## Owner tools

| Tool | Job |
|---|---|
| `tools/validate.py` | Check the catalog and its files; exit 1 on any error. |
| `tools/add_game.py` | Add a ROM to the catalog (all checks first, `--dry-run`; `--controls` for the "How to play" line). Also `plan_update`/`apply_update`, the update that `review.py approve` and the local API make. |
| `tools/remove_game.py` | Remove a game's entry and folder; prints the `review.py ban` command for its ROM. The offline way: the admin page's Library (Remove) is the usual one. |
| `tools/gbrom.py` | Inspect ROM headers. |
| `tools/review.py` | List, show, fetch, approve (a new version of a live game as an update of it: `--updated-at`, or `--as-new`) or reject (optionally banning) submissions, manage ROM bans, read and dismiss reports, and read and delete feedback on any deployment, using `BREW_RETRO_URL` and `BREW_RETRO_ADMIN_TOKEN`. The admin page does the same in a browser; `review.py` stays for scripting and for approving without GitHub. |
| `tools/package.py` | Validate, then write what is deployed: `dist/` for the automatic build, or a zip. |
| `tools/cards.py` | Redraw the site-wide link-preview card, `site/assets/img/card.png` (committed; a test checks it is current). Also draws each game's card for `package.py` and `serve.py`. |
| `tools/serve.py` | Local preview with the whole API. |

Libraries behind them: `catalog.py` (games.json text edits), `rules.py` (the shared limits and
id/day/hash conventions), `files.py` (project paths, atomic writes), `submission.py` (upload
rules), `moderation.py` (the word matcher, reading the lists from the worker), `localapi.py`
(the local API), `statsdb.py` (sqlite stats), `pngutil.py` (PNG size,
placeholder covers, and decoding any PNG for the cards), `pagemeta.py` (the game page's head and
the sitemap). Every CLI takes `--site-dir`, prints errors to stderr and exits 0 or 1.

## Local development

`python3 tools/serve.py [--port 8000] [--site-dir DIR] [--pending-dir DIR] [--stats-db FILE] [--admin-host NAME]` serves `site/` on
127.0.0.1 with `Cache-Control: no-store` and answers `/api/` with `tools/localapi.py`:

| Production | Local |
|---|---|
| `_worker.js` | `localapi.py`: same routes, check order, status and error codes (messages may be worded differently) |
| KV `SUBMISSIONS` | `.local/<id>/record.json`, `rom.gbc`, `cover.png`; bans in `.local/bans.json`, reports in `.local/reports/<id>.json`, feedback in `.local/feedback/<id>.json` (`--pending-dir`) |
| D1 `DB` | `.local/stats.sqlite3` (`--stats-db`), running the worker's own SQL |
| secret `ADMIN_TOKEN` | env `BREW_RETRO_ADMIN_TOKEN`, default `dev-token-local-only` |
| var `ADMIN_HOST` | `serve.py --admin-host NAME` (default: the admin page on every host) |
| Publishing as a GitHub commit | `add_game.py`'s edit of the served site folder (no git; same checks, order and answers, `commit: null`; always available); an update is `add_game.plan_update`'s edit of it |
| Removing a game as a GitHub commit | `catalog.py` `remove_entry` and the game folder deleted in the served site folder, as `remove_game.py --yes` (no git; same checks, order and answers, `commit: null`, the same optional ban) |
| Owner emails, Discord, usage alerts | not sent |
| Request estimate (`usage_days`) | not kept: the overview says `sampled: false` |
| `site/_routes.json`, `site/_headers` | not applied (every response is `no-store`); the three Cloudflare files are hidden, as in production |
| The worker's game page, the build's cards and sitemap | `serve.py` makes them on request from the served folder (`pagemeta.py`, `cards.py`): `/game.html` and `/game` with the game's head (and `noindex` as the worker sets it), `/cards/<slug>.png`, `/sitemap.xml` |
| KV rate-limit counters (submissions, reports and feedback) | in memory, reset on restart |
| Workers cache for `/api/stats` | none |

The admin page is at `http://127.0.0.1:8000/admin/` (token `dev-token-local-only`); the cookie
has no `Secure` flag on plain-http localhost. Publishing and removing there write into the served
site folder, so pass `--site-dir` with a copy of `site/` to try them without touching the real one.
`review.py` works against the local server too (`BREW_RETRO_URL=http://127.0.0.1:8000`), and
`fetch` saves into `.local/<id>/`. On localhost the pages also load optional stand-ins from
`site/assets/js/dev/` (for example fake API answers chosen with `?stub=`); they are never deployed.

Tests: `python3 -m unittest discover -s tests -v` for the tools, the local API and the worker's
SQL on sqlite3. The worker's own tests run in a browser: serve the project root
(`python3 -m http.server 8131 --bind 127.0.0.1`) and open
`http://localhost:8131/tests/worker/index.html`; the page title becomes `PASS n/n` or `FAIL k/n`.
They use fakes for KV, D1 (which runs the exported SQL strings), the Cache API and GitHub (a
small repository behind the Git Data endpoints, through `handle()`'s injectable `fetch`), inject
the clock and the usage sample's randomness, and inject
the placeholder word lists from `tests/moderation-cases.json` through `handle()`'s test-only
`wordLists` dependency, so no test spells out an offensive word.

## Deploy

The Cloudflare Pages project is connected to the GitHub repository. Every push to `main` runs
the build command `python3 tools/package.py --dir dist` and publishes `dist/`:

1. `package.py` validates the catalog; a failure fails the build and the previous deployment
   stays live. A game published from the admin page is an ordinary commit and goes through the
   same build.
2. It copies the contents of `site/` to `dist/`, leaving out `.DS_Store`, `__pycache__/` and every
   `dev/` folder (except a game called `dev`), and refuses if anything under `site/` looks like
   local data or a secret (`.local`, `_pending`, `.env*`, `record.json`, `*.sqlite3`, `*.sqlite`,
   `*.db` and their journals).
3. It writes the files made from the catalog: `cards/<slug>.png` for every game (`tools/cards.py`:
   the 160x144 cover scaled 3x with nearest-neighbour sampling, as the label of a cartridge tinted
   from it as `cart-tint.js` does, beside the wordmark; a cover it cannot read leaves a blank
   screen rather than failing the build) and `sitemap.xml` (`tools/pagemeta.py`). It refuses if
   `site/` holds a `sitemap.xml` or a `cards/` folder. A game published from the admin page is a
   commit, so its card and sitemap line come with that build; nothing is drawn at request time.

Without `--dir` it writes the same files as `brew-retro-site.zip` (sorted, fixed timestamps) for
a manual drag-and-drop deployment.

`_worker.js`, `_routes.json` and `_headers` must sit at the root of the output; `package.py`
checks that. There is no database migration step (tables create themselves, `usage_days` too).

### Configuration

Set on the Pages project (Settings → Bindings, and Settings → Variables and Secrets, for
Production and Preview), then redeploy:

| Name | Kind | Example | What it does |
|---|---|---|---|
| `SUBMISSIONS` | KV binding | a KV namespace | Pending submissions, bans, reports, feedback. Without it: 503 `storage_unavailable`. |
| `DB` | D1 binding | a D1 database | Play counts, likes, the request estimate, the email cap. Without it: stats 503, no email. |
| `ADMIN_TOKEN` | secret | 32+ random characters | Admin access (Bearer and sign-in). Under 16 characters: 503 `admin_disabled`. Changing it signs everyone out. |
| `ADMIN_HOST` | plain variable | `admin.playbrewretro.com` | The only host serving `/admin/` and the sign-in cookie. Unset: any host. Must start with `admin.` for the home-page redirect. |
| `GITHUB_TOKEN` | secret | a fine-grained token, this repository only, Contents: Read and write | Publishing from the admin page. Without it (or `GITHUB_REPO`): 503 `publish_disabled`. |
| `GITHUB_REPO` | plain variable | `Jc-hammond/BrewRetro` | The repository publishing commits to. |
| `GITHUB_BRANCH` | plain variable | `main` (the default) | The branch publishing moves; Cloudflare deploys it. |
| `EMAIL_API_TOKEN` | secret | the email provider's API key | Owner emails, with the next three. |
| `EMAIL_API_URL` | plain variable | `https://api.resend.com/emails` | The send endpoint (https only). |
| `ALERT_EMAIL_TO` | plain variable | `owner@example.com` | Who gets the emails. |
| `ALERT_EMAIL_FROM` | plain variable | `Brew Retro <alerts@playbrewretro.com>` | The sender; must be a verified sender or domain at the provider. |
| `DISCORD_WEBHOOK_URL` | secret | a channel webhook URL | Optional one-line Discord notices of submissions, reports and feedback. |
