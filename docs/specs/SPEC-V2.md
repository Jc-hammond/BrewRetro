> Historical build brief, kept for reference. The current system is described in [docs/ARCHITECTURE.md](../ARCHITECTURE.md).

# Chromatic Hub v2 — play counts, likes, handheld player, design and performance pass

Read `SPEC.md` and `SPEC-V1-UPLOAD.md` first; their hard constraints still apply (no Node, no npm,
no build step, no downloads, no third-party code, fonts, CDNs or analytics; relative URLs; Python
3.9 stdlib only). This file is the contract between three implementer sessions working in
parallel in this folder. Do not edit it; report disagreements in your final report.

The site is live at `https://chromatic-hub.pages.dev`, deployed by dragging a zip of `site/` into
the Cloudflare Pages dashboard, with `site/_worker.js` (Pages advanced mode) as the whole backend.

## Ownership

```
SPEC-V2.md                                             orchestrator (read-only)
site/_worker.js, tests/worker/**, tools/**, tests/*.py, README.md, .gitignore     STATS session
site/play/**                                           DEVICE session
site/*.html, site/assets/**                            DESIGN session
```
`site/games.json`, `site/games/**`, `site/vendor/**` stay read-only for everyone.

## Shared browser storage (same origin; every access wrapped in try/catch)

| key (`localStorage`) | value | writer | readers |
|---|---|---|---|
| `chromatic-hub:voter` | 32 lowercase hex chars, random, created on first need | whoever needs it first | DEVICE, DESIGN |
| `chromatic-hub:likes` | JSON array of liked slugs | DESIGN | DESIGN |
| `chromatic-hub:shell` | one shell colour id from the table below | DEVICE (picker in the player), DESIGN (may also offer it) | DEVICE, DESIGN |

Voter id creation, identical everywhere: 16 bytes from `crypto.getRandomValues`, hex-encoded.
When storage is unavailable, use an in-memory id for the page's lifetime.

### Shell colours (the handheld's body colour, also the site's accent)

| id | name | hex |
|---|---|---|
| `wave` (default) | Wave | `#2F7FE0` |
| `inferno` | Inferno | `#E0452B` |
| `leaf` | Leaf | `#3FA65A` |
| `bubblegum` | Bubblegum | `#F06BA8` |
| `volt` | Volt | `#F2C230` |
| `midnight` | Midnight | `#2B2B33` |

A change is broadcast with a `storage` event (other tabs/frames get it natively) and, from the
player to its parent, `{ source: "chromatic-hub-player", type: "shell", shell: "<id>" }`.

## Stats API (STATS session; consumed by DEVICE and DESIGN)

Storage is a Cloudflare **D1** database bound as **`DB`** (SQLite). KV stays for submissions only.
The worker creates its tables itself on first use (`CREATE TABLE IF NOT EXISTS`), so there is no
manual migration step. If `env.DB` is missing every stats route returns 503 `stats_unavailable`
and the rest of the site keeps working. JSON conventions and error shape are as in v1.

- `GET /api/stats` → `200 { "games": { "<slug>": { "plays": 12, "plays7d": 5, "likes": 3 } }, "generatedAt": "<ISO>" }`
  with `Cache-Control: public, max-age=60`. Games with no activity may be absent (treat as zeros).
  `plays7d` = plays in the last 7 UTC days including today.
- `POST /api/plays` body `{ "slug": "…", "voter": "<32 hex>" }` → `200 { "counted": true|false }`.
  Counts at most one play per voter per game per UTC day.
- `POST /api/likes` body `{ "slug": "…", "voter": "<32 hex>", "liked": true|false }` →
  `200 { "liked": true|false, "likes": <new total> }`. Idempotent: liking twice counts once.

Rules for both POSTs: `Content-Type: application/json`, body at most 1 KB (else 413 `too_large`);
`slug` must match the v0 slug pattern **and** exist in `games.json` (else 404 `unknown_game`);
`voter` must be exactly 32 lowercase hex (else 400 `invalid_field`); per-client limits per UTC day
(client = SHA-256 of `CF-Connecting-IP` + day, never the raw IP): 300 plays, 60 like changes →
429 `rate_limited`. Responses are `no-store`. No cookies, no IP storage, no user agents stored.

Old per-voter play marks and rate-limit rows are pruned opportunistically (older than 2 days).

## Player (DEVICE session)

The player becomes a **handheld**: the screen sits inside a device shell with a working D-pad,
A and B, Start and Select, drawn in HTML/CSS/inline SVG. It should read as "playing on a slightly
enlarged colour handheld from this family": portrait body in a bold solid shell colour, screen
with a dark bezel in the upper half, D-pad lower left, two round action buttons lower right set on
a slight diagonal, small Start/Select pills, speaker slots at the bottom right. It is an original
drawing that evokes the Chromatic: **no ModRetro, Nintendo or other logos, wordmarks or product
names anywhere on it.**

- Layout is chosen from the player's own viewport:
  - **device** when the viewport is portrait-ish (width/height ≤ 0.8): the whole handheld, aspect
    ratio exactly **5:8**, letterboxed and centred, scaled to fit;
  - **screen** otherwise: the screen only, as today (overlay controls, touch buttons on
    coarse pointers). Existing 10:9 embeds therefore keep working unchanged.
  - `ui=device` / `ui=screen` in the query string forces one.
- In device layout the shell's buttons are the controls for mouse, touch and pen (multi-touch,
  D-pad diagonals and sliding as today) and they visibly press when the matching keyboard key or
  gamepad button is held. Pause, mute, fullscreen and the shell colour picker live on the shell in
  a way that does not look like a web toolbar.
- The screen keeps exact integer-friendly pixel scaling inside the bezel (`image-rendering: pixelated`).
- Shell colour comes from `chromatic-hub:shell` (default `wave`), reacts live to `storage` events,
  and the in-player picker writes the key and posts the `shell` message.
- **Play counting:** when a catalog game starts (the existing once-per-load `started` moment), the
  player sends `POST ../api/plays` with the slug and voter id, using `fetch(..., { keepalive: true })`,
  ignoring any failure. Never in `?local=1` mode.
- Everything in the v0/v1 player contract is unchanged: `?g=`, `?local=1`, all messages, saves,
  keyboard map, error states, gesture-to-start, capture.
- Performance: load the emulator with streaming compilation where the server allows it, fetch the
  ROM and the WebAssembly in parallel, do not start any of that before the user shows intent
  (pointer over / focus / touch on the Play control may warm it up), no work at all while paused
  or while the page is hidden, stop the frame loop when the player is scrolled out of view
  (pausing the game), no layout thrash in the frame loop, no per-frame allocations.

## Site (DESIGN session)

### Design pass
The current pages are competent but generic. Give the site a point of view that belongs to this
project: a small, colourful, slightly toy-like handheld and the home-made games people build for
it. Decide on one clear concept and carry it through every page (library, game, upload, about,
404) — typography, colour, spacing, card treatment, buttons, empty/loading/error states, footer.
Starting points, not requirements: game cards treated as cartridges or boxed games with the
cover as label art; hardware-flavoured controls; a pixel-grid or scanline texture used sparingly;
a drawn pixel wordmark (inline SVG) instead of plain text for the brand.
- The accent colour follows the chosen shell colour (table above), read from `chromatic-hub:shell`
  and updated live from `storage` events and the player's `shell` message. Every shell colour must
  keep text contrast at WCAG AA in light and dark schemes (derive readable on-accent text colours).
- System font stacks only, but used with intent (weights, widths, a monospace or rounded stack
  where it suits). No stock gradients-and-glass look, no emoji as icons.
- Cover art stays the star and always renders crisp.
- All existing behaviour, text content rules, accessibility and responsive requirements from the
  earlier specs still hold. Nothing that works today may stop working.

### Game page and the handheld player
The player iframe is now the device layout: give it a 5:8 box (`aspect-ratio: 5 / 8`) sized so the
whole handheld is visible without scrolling on common laptop heights (cap its height around
`min(82vh, 760px)`) and full-width on phones. Rework the page layout around that tall object
(two-column on wide screens). The embed snippet stays the 480x432 screen-only iframe.
`upload.html` keeps its landscape capture iframe.

### Play counts and likes
- Fetch `api/stats` once per page view, without blocking first render; if it fails or is
  unavailable, show no numbers and no errors.
- Library cards show plays and likes compactly (hide zero counts rather than showing "0").
  Sort options become `new` (default), `plays` ("Most played"), `trending` (by `plays7d`),
  `likes` ("Most liked"), `az`; query-string behaviour as before.
- Game page: play count, and a Like button (a real `<button aria-pressed>`) with the total.
  Clicking updates optimistically, sends `POST api/likes`, reconciles with the response, and
  reverts with a quiet message on failure. Liked state is remembered in `chromatic-hub:likes`.
- Number formatting: 999, 1.2K, 34K, 1.2M.

### Performance pass
Make first paint and interaction as fast as the design allows without a build step: no
render-blocking work beyond one stylesheet; `modulepreload` for the page's module graph;
`games.json` fetched early (preload) and only once per page; cover images with explicit
`width`/`height`, `decoding="async"`, `loading="lazy"` below the first row and
`fetchpriority="high"` on the first row; zero layout shift while the catalog and stats load;
the game page must not fetch the emulator, WebAssembly or ROM until the player needs them;
event handlers passive where possible; no unused CSS left behind from the old design; keep
total CSS and JS for a first library view small and report the before/after byte and request counts.

## Backend extras (STATS session)

- For asset responses passed through from `env.ASSETS`, add `Cache-Control: public, max-age=86400`
  to paths under `/vendor/` and to `/games/**` files (ROMs and covers), preserving status, body
  and all other headers (including 304s and range responses). Do not touch `games.json` or HTML.
- `tools/serve.py` mirrors the stats API locally using `sqlite3` (database file under the
  pending dir by default, `--stats-db` to override), using the **same SQL statements** as the
  worker. Keep all SQL in `_worker.js` inside one block delimited by the exact comment lines
  `/* SQL:BEGIN */` and `/* SQL:END */`, as plain string literals with `?1`-style parameters,
  so a Python test can extract every statement and run it against `sqlite3`.
- `tools/package.py`, `README.md` updated for the new binding and routes.

## Local ports

STATS 8121 (project root static for worker tests) and 8123 (serve.py); DEVICE 8122; DESIGN 8124.
Stop any server you start.
