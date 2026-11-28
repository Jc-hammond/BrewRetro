> Historical build brief, kept for reference. The current system is described in [docs/ARCHITECTURE.md](../ARCHITECTURE.md).

# Chromatic Hub v1 — upload form (shared spec)

Read `SPEC.md` first: its hard constraints (no Node, no npm, no build step, no downloads, no
third-party code, relative URLs, Python 3.9 stdlib only) and catalog rules still apply. This file
adds game submissions. It is the contract between three implementer sessions working in parallel
in this folder. Do not edit it; report disagreements in your final report.

## What v1 adds

A visitor drops a `.gbc` on `upload.html`, captures a cover from the running game, fills a short
form and submits. The submission lands in a **pending queue**. Nothing is public until the site
owner approves it from the command line, which adds it to `site/games.json`; the owner then
redeploys. No accounts.

The site is deployed to Cloudflare Pages by dashboard drag-and-drop of a zip of `site/`. That
mode does not support a `functions/` folder but does support a single **`site/_worker.js`**
(Pages "advanced mode", ES module syntax, plain JavaScript, no imports from npm). Storage is one
Workers KV namespace bound as **`SUBMISSIONS`**. Secrets/vars: **`ADMIN_TOKEN`** (required for
admin routes), **`DISCORD_WEBHOOK_URL`** (optional).

## Ownership

```
SPEC-V1-UPLOAD.md                      orchestrator (read-only)
site/_worker.js, tests/worker/**       WORKER session
site/upload.html, site/assets/**, site/index.html, site/game.html, site/about.html,
  site/404.html, site/play/**          UPLOAD session
tools/**, tests/*.py, README.md, .gitignore            TOOLS session
```
`site/games.json`, `site/games/**`, `site/vendor/**` stay read-only for everyone.

## Limits and validation (identical in browser, worker, and Python)

ROM:
- size is a power of two, 32 KiB (32768) to 4 MiB (4194304) inclusive, and equals
  `32768 << header[0x148]`
- Nintendo logo bytes at 0x104–0x133 are correct
- header checksum at 0x14D is correct (`x = 0; for i in 0x134..0x14C: x = (x - b[i] - 1) & 0xFF`)
- CGB flag at 0x143 is `0xC0` ("only") or `0x80` ("enhanced")
- its SHA-256 is not already in `games.json` and not already pending

Cover: PNG, exactly 160x144 (read from IHDR), at most 200 KB.

Fields (`meta`):
| field | rule |
|---|---|
| `updates` | optional (added later, see SPEC-V4 §9): the slug of a live game this is a new version of; must be in `games.json` |
| `title` | 1–60 chars after trim |
| `description` | 1–280 chars after trim |
| `controls` | optional (added later, SPEC-V4 §9): "How to play", 1–160 chars, one line, the description's moderation rules |
| `creatorName` | 1–40 chars after trim |
| `creatorUrl` | optional, `http:`/`https:` URL, max 200 chars |
| `tags` | 1–3 distinct values from the `SPEC.md` tag list |
| `sourceUrl` | optional, `http:`/`https:` URL, max 200 chars |
| `license` | optional, max 40 chars |
| `concept` | optional, max 600 chars |
| `verifiedOnChromatic` | boolean |
| `contactEmail` | required, max 120 chars, simple `x@y.z` shape; **private**, never published |
| `confirmOriginal` | must be `true` |

Text fields reject control characters other than newline in `description`/`concept`.

## HTTP API (implemented by `site/_worker.js`; mirrored by `tools/serve.py` for local dev)

All responses are JSON with `Cache-Control: no-store`. Errors:
`{ "error": { "code": "<machine_code>", "message": "<human sentence>", "field": "<name or null>" } }`.
Same-origin only: no CORS headers. Any path not under `/api/` is passed to `env.ASSETS.fetch(request)`.
Unknown `/api/` paths → 404 `not_found`; wrong method → 405 `method_not_allowed`.

### `POST /api/submissions`
`multipart/form-data` with parts: `rom` (file), `cover` (file), `meta` (string, JSON object with
the fields above), `website` (honeypot text field).

Order of checks and results:
1. `Content-Length` missing or over 5 MiB → 413 `too_large` (do not read the body).
2. Per-client rate limit: at most 10 accepted submissions per UTC day per client → 429 `rate_limited`.
   `POST /api/admin/submissions` (admin token or sign-in) is the same upload without this limit.
   Client = `CF-Connecting-IP`; store only a SHA-256 of `ip + day` in the key, never the raw IP.
3. Honeypot `website` non-empty → respond exactly like success (201 with a random id) and store nothing.
4. Parse and validate `meta` → 400 `invalid_field` with `field`.
5. Validate `rom` → 400 `invalid_rom` (message says which rule), and `cover` → 400 `invalid_cover`.
6. Duplicate SHA-256 in the live catalog (read `games.json` via `env.ASSETS`) or pending → 409 `duplicate`.
7. More than 100 pending submissions → 503 `queue_full`.
8. Store, optionally notify Discord, respond `201 { "id": "<id>" }`.

`id` = `<Date.now() in base36>-<8 random hex chars>`.

KV layout (namespace `SUBMISSIONS`):
- `sub:<id>` → JSON record; KV **metadata** on this key holds the list summary
  `{ title, creatorName, receivedAt, sizeBytes, sha256 }` (must stay under 1024 bytes)
- `rom:<id>` → ROM bytes; `cover:<id>` → PNG bytes
- `sha:<sha256>` → `<id>` (pending-duplicate index)
- `rl:<yyyy-mm-dd>:<hash>` → count, with a 2-day TTL

Record:
```json
{
  "id": "…", "receivedAt": "2026-11-13T22:10:00.000Z",
  "title": "…", "description": "…",
  "creator": { "name": "…", "url": "https://…" },
  "tags": ["arcade"], "sourceUrl": "https://…", "license": "MIT", "concept": "…",
  "verifiedOnChromatic": false, "contactEmail": "…",
  "rom": { "sizeBytes": 32768, "sha256": "…", "cgb": "only", "headerTitle": "…" },
  "cover": { "sizeBytes": 1234 }
}
```
Optional fields are omitted when empty.

Discord: when `env.DISCORD_WEBHOOK_URL` is set, POST `{ "content": "New Chromatic Hub submission: <title> by <creatorName> (<size> KB), id <id>" }`
with `ctx.waitUntil`; a failure never fails the submission. Never include the contact email.

### Admin routes
Require `Authorization: Bearer <ADMIN_TOKEN>`, compared in constant time. If `env.ADMIN_TOKEN` is
unset or shorter than 16 chars → 503 `admin_disabled`. Wrong/missing token → 401 `unauthorized`.

- `GET /api/admin/submissions` → `200 { "submissions": [ { "id", "title", "creatorName", "receivedAt", "sizeBytes", "sha256" } ] }`, oldest first (from KV list metadata; follow the list cursor).
- `GET /api/admin/submissions/<id>` → `200` the full record.
- `GET /api/admin/submissions/<id>/rom` → `200 application/octet-stream` bytes.
- `GET /api/admin/submissions/<id>/cover` → `200 image/png` bytes.
- `DELETE /api/admin/submissions/<id>` → `200 { "deleted": true }`; removes `sub:`, `rom:`, `cover:` and `sha:` keys. Unknown id → 404 `not_found`.

`<id>` must match `^[a-z0-9]{6,12}-[0-9a-f]{8}$` before any KV access.

## Player "local ROM" mode (UPLOAD session implements in `site/play/`)

`play/index.html?local=1` (no `g`) waits for a ROM from its parent frame instead of the catalog.
- It accepts messages only when `event.source === window.parent` and `event.origin === location.origin`.
- Parent → player: `{ target: "chromatic-hub-player", type: "load-rom", rom: <ArrayBuffer>, title: "<string>" }`.
  The player shows the usual Play control (no cover image) and starts on the first gesture.
  A second `load-rom` replaces the running game.
- Parent → player: `{ target: "chromatic-hub-player", type: "capture" }` → player replies
  `{ source: "chromatic-hub-player", type: "capture", png: <ArrayBuffer> }` with a PNG of the current
  160x144 frame, or `{ source: "chromatic-hub-player", type: "error", code: "not-running" }` before the game has started.
- No battery-save persistence in local mode. Existing `?g=` behaviour and messages are unchanged.

## Upload page (UPLOAD session)

`upload.html`, linked from the header nav on every page as "Upload", and from `about.html`
("Share your game" now points here instead of saying submissions open soon).

Flow on one page, each step revealed when the previous is satisfied:
1. **Drop your ROM** — drag-and-drop zone plus a file button. Validate in the browser with the
   rules above (shared pure module `assets/js/romcheck.js`); show exactly what is wrong in plain
   words, or a summary line (header title, size, colour support) when it passes.
2. **Capture a cover** — the game runs in the player iframe (`?local=1`). "Use this frame as the
   cover" captures; the captured cover is shown at card size with a "Retake" option.
3. **Details** — the fields above with live character counts and inline validation; tags as
   toggle chips (max 3); the `confirmOriginal` checkbox reads: "I made this game, or have the
   right to share it. It is original homebrew, not a commercial game or a copy of one."
   A note under the email field: "Only used to contact you about this submission. Never published."
   A visually hidden honeypot text input named `website` (`tabindex="-1"`, `autocomplete="off"`).
4. **Submit** — one `fetch("api/submissions", { method: "POST", body: FormData })` (relative URL).
   Disable the button while sending; map every error `code` to a friendly message, focusing the
   offending field when `field` is set. On 201 replace the form with a confirmation that shows
   the submission id and says the game appears after review.

Draft text fields survive an accidental reload (`sessionStorage`, wrapped in try/catch). Same
design language, accessibility and responsiveness standards as the rest of the site.

## Owner tools (TOOLS session)

- `tools/serve.py` additionally implements the whole HTTP API above for local development,
  storing submissions under `_pending/<id>/` (`record.json`, `rom.gbc`, `cover.png`) at the
  project root; admin token from env `CHROMATIC_HUB_ADMIN_TOKEN` (default `dev-token-local-only`).
  Rate limiting may be in-memory.
- `tools/review.py` — talks to any deployment of the API. Config: `--url` / env `CHROMATIC_HUB_URL`
  and env `CHROMATIC_HUB_ADMIN_TOKEN` (never a command-line flag; never printed).
  Commands: `list`; `show <id>`; `fetch <id>` (downloads to `_pending/<id>/`);
  `approve <id> [--slug S] [--added-at D] [--keep-remote] [--dry-run]` (fetch, re-validate ROM and
  cover locally, add to the catalog exactly as `add_game.py` would, then delete the remote
  submission); `reject <id> --yes`.
  The contact email is shown by `show` but never written into `site/`.
- `tools/package.py` — runs validation, then writes `chromatic-hub-site.zip` from `site/` with
  files at the zip root, excluding `.DS_Store`; refuses to package if validation fails or if
  anything under `site/` looks like a secret or a pending submission.
- `.gitignore` gains `_pending/`, `.env`, `.env.local`.

## Local ports

WORKER 8111 (serve the project root: `python3 -m http.server 8111`), UPLOAD 8112, TOOLS 8113.
Stop any server you start.
