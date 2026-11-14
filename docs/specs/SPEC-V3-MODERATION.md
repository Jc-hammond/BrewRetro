# Chromatic Hub v3 — content filtering, bans and reports (build brief)

Read `docs/ARCHITECTURE.md` first: it describes the system as built and its constraints (no Node,
no build step, no third-party code, relative URLs, Python 3.9 stdlib only, backend is the single
file `site/_worker.js`). This brief adds moderation. It is the contract between two implementer
sessions working in parallel. Do not edit it; report disagreements in your final report.

Every submission is already reviewed by the owner before it goes public. Filtering is a first
line that saves the owner time and keeps the worst text out of the queue; it is not the only
defence.

## Ownership

```
docs/specs/SPEC-V3-MODERATION.md                              orchestrator (read-only)
site/_worker.js, tests/**, tools/**, README.md, docs/ARCHITECTURE.md, .gitignore   BACKEND session
site/*.html, site/assets/**                                   SITE session
```
`site/play/**`, `site/games.json`, `site/games/**`, `site/vendor/**` are not touched.

## 1. Text rules for submissions (`POST /api/submissions`, the `meta` fields)

Applied to `title`, `description`, `creatorName`, `license`, `concept` after the existing
trimming and NFC normalisation, and to the ROM's header title where noted.

### 1a. Hidden and deceptive characters → 400 `invalid_field` (with `field`)
Reject a value containing any of:
- Unicode format characters (`\p{Cf}`), except U+200D when the character immediately before it
  is `\p{Extended_Pictographic}` (so emoji sequences still work);
- private-use characters (`\p{Co}`);
- three or more combining marks in a row (`\p{M}{3,}`).
Message: "<Label> contains invisible or unusual characters. Please retype it."
This rule is safe to mirror in the browser and in Python.

### 1b. Links → 400 `invalid_field`
`creatorUrl` and `sourceUrl` must be `https:` (no longer `http:`), with no credentials, as now.
Message: "<Label> must be an https:// link."

### 1c. Blocked language → 400 `content_rejected` (new code, with `field`)
Message, always the same shape and never echoing the matched text:
"Please choose different wording for the <label>."
Also applied to the ROM header title, reported with `field: "rom"` and the message
"This ROM's built-in title contains language we can't list."

### 1d. Flags (accepted, but marked for the owner)
A stored record gains `flags`: an array (omitted when empty) of
`{ "type": "language" | "commercial_title" | "contact_info" | "link", "field": "<field>", "note": "<short owner-facing note>" }`.
- `language`: mild profanity (flag-tier list) in any text field or the ROM header title.
- `commercial_title`: `title` or the ROM header title matches a well-known commercial game or
  publisher name (flag-tier list of franchises).
- `contact_info`: `description` or `concept` contains something shaped like an email address or
  a phone number (9 or more digits allowing spaces, dashes, dots, parentheses, leading `+`).
- `link`: `creatorUrl` or `sourceUrl` host is an IP address, a punycode (`xn--`) name, or a
  known link shortener.
The KV list metadata for `sub:<id>` gains `flags: <count>`; `GET /api/admin/submissions` items
gain `flags` (a number). Keep the metadata under 1024 bytes.

### Matching (blocked and flag tiers use the same matcher)
Normalise a copy of the text: NFKD, drop combining marks, lowercase, map look-alikes
(`0→o 1→i 3→e 4→a 5→s 7→t @→a $→s !→i`), split into tokens on anything that is not a letter,
collapse runs of the same letter to one, and additionally join runs of single-letter tokens
("f u c k" style spacing) into one token. A term matches only as a **whole token**, optionally
with a simple suffix (`s`, `es`, `ed`, `er`, `ers`, `ing`), compared after the same collapsing;
multi-word terms match consecutive tokens. No substring matching (so innocent words that happen
to contain a term are never caught).

### The word lists
- English only. Three lists: **blocked** (slurs and hate terms, explicit sexual terms, the most
  severe profanity), **flagged** (ordinary profanity and crude terms), **commercial** (roughly
  40–60 well-known game franchises and publishers).
- They live **only** in `site/_worker.js`, between the exact comment lines
  `/* MODERATION:BEGIN */` and `/* MODERATION:END */`, as JSON-compatible array literals of
  lowercase strings assigned to `const BLOCKED_TERMS`, `const FLAGGED_TERMS`,
  `const COMMERCIAL_TERMS`. The Python local API reads the lists by parsing that block out of
  the worker file, so there is one copy. The worker source is never served to browsers and no
  list is shipped in browser code.

## 2. Banned ROMs

A KV key `ban:<sha256>` → `{ "at": "<ISO>", "reason": "<optional text, max 200>" }` marks a ROM
that may not be resubmitted. `POST /api/submissions` checks it after ROM validation and before
the duplicate check → 403 `rom_banned`, field `rom`, message
"This ROM was removed from the library and can't be submitted again."

Admin routes (same auth as the existing admin routes):
- `GET /api/admin/bans` → `200 { "bans": [ { "sha256", "at", "reason" } ] }`
- `POST /api/admin/bans` JSON `{ "sha256": "<64 hex>", "reason": "…" }` → `200 { "banned": true }`
- `DELETE /api/admin/bans/<sha256>` → `200 { "deleted": true }` (404 `not_found` if absent)

## 3. Reports

Public: `POST /api/reports`, `Content-Type: application/json`, body at most 2 KB:
```json
{ "slug": "meteor-mayhem", "reason": "broken" | "not_original" | "offensive" | "other",
  "details": "…", "contactEmail": "…", "website": "" }
```
- `slug` must exist in the catalog (404 `unknown_game`).
- `details`: 0–500 chars; required (at least 10 chars) unless `reason` is `broken`. Rule 1a
  applies; the word lists do **not** (a report may need to quote what it is about).
- `contactEmail` optional, same shape rule and limit as submissions; private.
- `website` is a honeypot: non-empty → respond like success, store nothing.
- Per-client limit: 5 reports per UTC day → 429 `rate_limited`. At most 200 open reports →
  503 `queue_full`.
- Stored in KV as `rep:<id>` (id format as for submissions) with list metadata
  `{ slug, reason, receivedAt }`. Response `201 { "id": "…" }`.
- Discord, when configured: "New Chromatic Hub report: <slug> (<reason>), id <id>". Never the
  details or the email.

Admin: `GET /api/admin/reports` (oldest first, from metadata), `GET /api/admin/reports/<id>`
(full record), `DELETE /api/admin/reports/<id>`.

## 4. Owner tools (BACKEND)

`tools/review.py`:
- `list` shows a flags column; `show <id>` prints each flag and a short review checklist
  (play it; cover is appropriate; text is fine; links go where they say; it is the uploader's own work).
- `reject <id> --yes [--ban] [--reason TEXT]` — with `--ban`, also bans the ROM's SHA-256.
- `bans`, `ban <sha256> [--reason TEXT]`, `unban <sha256> --yes`.
- `reports`, `report <id>`, `dismiss <id> --yes`.
`tools/remove_game.py` prints, after removing a game, the exact `review.py ban <sha256>` command
to stop it being resubmitted (it does not call the network itself).
`tools/localapi.py` mirrors every new route and rule, reading the word lists from the worker file.

## 5. Site (SITE session)

- **Report form** on the game page replaces the `mailto:` "Report a problem" link: a small form
  in a `<dialog>` (with a non-dialog fallback) offering the four reasons as plain-language
  choices ("It doesn't work", "It isn't the uploader's own work", "It's offensive or
  inappropriate", "Something else"), a details box (required unless "It doesn't work"), an
  optional email with the note "Only used to follow up. Never published.", the hidden honeypot,
  clear sending / success / error states for every documented code, in the site's design language.
- **Upload flow**: handle `content_rejected` and `rom_banned` (show the server's message next to
  the field it names, keep the user's work, move to the step that owns the field); mirror rule
  1a and 1b in the browser validation with the same messages.
- **Outbound links** built from catalog data (`creator.url`, `sourceUrl`) get
  `rel="nofollow ugc noopener"`.
- **About page**: a short "What's allowed" policy — your own original Game Boy Color homebrew;
  no hate, harassment, sexual content, or other people's games, characters, music or art;
  every submission is reviewed by a person; how to report a game (the Report button) and how to
  ask for a takedown.
- The localhost-only stubs in `assets/js/dev/` gain the new responses.

## Local ports

BACKEND 8151 (project root static for worker tests) and 8153 (`serve.py`); SITE 8154.
Stop any server you start; delete local submissions and reports you create.
