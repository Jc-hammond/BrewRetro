# Brew Retro v4 — admin page, email alerts, static routing (decision record)

What this round built and why, so later changes start from the reasons. `docs/ARCHITECTURE.md`
describes the system as built and stays the source of truth for details.

## 1. Static files do not run the worker

- `site/_routes.json` includes only `/api/*`, `/admin`, `/admin/*`, `/_worker.js` and
  `/_worker.js/*`. On the free plan every worker invocation counts against 100,000 a day; pages,
  scripts, ROMs and the emulator no longer do. `/_worker.js` stays included so the worker's own
  404 for its source keeps applying even if Cloudflare ever served the file.
- The one-day `Cache-Control` for `/games/*` and `/vendor/*` moved from the worker to
  `site/_headers`. The worker no longer touches static responses; a static path that still
  reaches it is passed to `env.ASSETS` unchanged.
- Rule for later: every new worker route needs an include rule. `tests/test_package.py` checks
  every API path literal and admin route name in the worker against `_routes.json`, and the
  Cloudflare limits (100 rules, 100 characters).
- `tools/serve.py` keeps answering everything `no-store` locally (reloads show edits) and hides
  `_worker.js`, `_routes.json` and `_headers`, as Pages does.

## 2. Owner notifications and usage alerts

- One function, `notifyOwner(request, env, ctx, deps, event)`, decides what goes where: Discord
  (unchanged messages, submissions and reports only) and email (submissions, reports, usage).
  Sends happen in `ctx.waitUntil`; failures are logged and never fail the request.
- Email is provider-neutral: `POST EMAIL_API_URL` with a Bearer `EMAIL_API_TOKEN` and
  `{ from, to, subject, text, html }`, any 2xx is success. Resend and Cloudflare Email Service
  both accept this; Cloudflare's needs a paid plan, so the owner may start with Resend. Email is
  off unless all four settings are present and the URL is https. (First built so that email off
  meant no sampling either; section 5 changed that so the admin page's meter works without email.)
- Request estimate: 1 in `USAGE_SAMPLE` (20) invocations adds 20 to today's `usage_days` row
  (UTC, matching Cloudflare's reset), via one upsert with `RETURNING`. Crossing 50/80/100% of
  `DAILY_REQUEST_LIMIT` raises `alerted` with a conditional `UPDATE … WHERE alerted < ?`; only the
  request whose update changed a row sends, so one email per threshold per day even under
  concurrency, and a jump past two thresholds sends one email for the higher.
- Daily cap: 30 submission/report emails per UTC day, counted in the same row by an upsert that
  only changes while under the cap. Usage alerts get 3 extra slots (`cap + 3`), so a flood of
  submissions cannot suppress the 100% warning; they still count.
- Without `DB` no email is sent (the cap could not be enforced); Discord is unaffected.
- The local API sends nothing.

## 3. Admin page on `admin.playbrewretro.com`

- Static files in `site/admin/` on the same Pages project, reached through the worker
  (`_routes.json`) so it can gate them: with `ADMIN_HOST` set, other hosts get the site's 404
  page (the worker asks `ASSETS` for a missing path; `/404.html` would be redirected). Admin
  responses add `X-Robots-Tag: noindex`, `frame-ancestors 'none'`, `no-referrer`; the HTML has
  `<meta name="robots" content="noindex">`.
- `/` on the admin host: one statement in the existing inline `<head>` script of `index.html`
  sends any host starting `admin.` to `admin/`. A worker route for `/` would have made every
  public home-page view a function request; `_redirects` cannot match on host.
- Sign-in: `POST /api/admin/session { token }` → cookie `brew_admin=<expiry ms>.<hex
  HMAC-SHA256(ADMIN_TOKEN, "brew-retro admin session v1:<expiry ms>")>`, `HttpOnly; Secure;
  SameSite=Strict; Path=/api/admin; Max-Age=604800` (`Secure` dropped only for plain-http
  localhost). Stateless: no session store, and rotating `ADMIN_TOKEN` signs everyone out. Cookies
  more than 7 days ahead are refused. `GET` reports `{ signedIn, publishing, publishTarget }`
  (`publishTarget` added in section 5); `DELETE` clears.
- Every admin route accepts the Bearer token (unchanged, any host, no Origin needed: review.py)
  or the cookie (admin host only). A present `Authorization` header is decisive; a wrong one is
  401 even with a good cookie. Cookie-carried requests other than GET/HEAD need `Origin` equal to
  the request's own origin (403 `bad_origin`); so do sign-in and sign-out. SameSite=Strict is the
  first line against cross-site requests; the Origin check is the second.
- Wrong token: 401 with a fixed message, no delay, nothing echoed or logged. The page clears the
  field after sign-in and stores nothing; the cookie is not readable by script.
- Play it: the page fetches the ROM from the admin API and posts it to
  `play/index.html?local=1` with the player's existing `load-rom` message (same-origin only).
  No pending ROM gets a public URL.

## 4. Approve & publish

- `POST /api/admin/submissions/<id>/publish { slug?, addedAt? }` makes exactly what
  `review.py approve` makes: the same re-checks (record vs ROM, upload rules without word
  lists), `add_game.slugify`, `build_entry` field order, `catalog.insert_first_entry` text edit
  (ported, with the same parse-back check), refusal of a taken slug or existing folder (no
  automatic suffix, as add_game.py), and then the same KV clean-up.
- `addedAt`: review.py uses the reviewer's local date, so the page sends the browser's local
  date; the API defaults to today in UTC and accepts only real dates from year 1 (validate.py's
  range).
- One commit through the Git Data API: ref → commit → tree; `site/games.json` read from that
  commit with the raw media type (the deployed copy can lag); a contents lookup for
  `site/games/<slug>`; two base64 blobs; a tree on the base tree (games.json inline as content);
  a commit with message `Add <title> by <creator>` + a line naming the admin page and id; a
  non-forced ref update. GitHub 409/422 on the ref update → 409 `publish_conflict`, retry.
  401/403/404/other/network → 502 `publish_failed` naming what to check, never the token.
- Retry safety: if the catalog at the branch head already lists the ROM's SHA-256, the earlier
  commit landed; the route only finishes the KV clean-up and answers `alreadyPublished: true`.
  The catalog entry is the marker because the commit is atomic: entry and files land together.
- Base64 for a 2 MiB ROM: chunked native `btoa` measured 12–15 ms in a desktop browser, over the
  ~10 ms CPU budget, so the worker uses `Uint8Array.prototype.toBase64` (well under 1 ms) and
  falls back to chunked `btoa` (chunks of 3 × 8192 bytes) where it is missing.
- Not configured (`GITHUB_TOKEN`, well-formed `GITHUB_REPO`) → 503 `publish_disabled`; the page
  says so up front (from `GET session`) and review and reject keep working.
- The local API publishes with add_game.py on the served site folder (no git), same checks,
  order and answers.
- Drift guard: `tests/admin-cases.json` (generated from the Python tools) holds records with the
  expected entry, `games.json` text and file paths, plus error cases. The browser tests run it
  through the worker and a fake GitHub; `tests/test_publish.py` runs it through add_game.py and
  the local API, and passes every resulting catalog through validate.py.

## 5. The review desk (second round)

The first admin page worked but read like a list. This round kept every action and made it a
desk one owner can use without thinking.

- Home answers "what needs me?" from one new route, `GET /api/admin/overview` (counts, the oldest
  wait, today's request estimate, what is switched on; never a secret value). It costs three KV
  list operations (1,000 a day on the free plan), so the other views pass the counts they already
  know to the header instead of asking again; it is asked once on load when the page opens
  elsewhere.
- The request sample now runs whenever `DB` is bound, email or not, at the same 1-in-20 cost, so
  the meter works for free. Alerts still need email, and without email nothing is marked as
  alerted, so turning email on mid-day still alerts.
- `publishTarget` (`github`, `site-folder` locally, or null) says where Approve & publish writes,
  so the page's wording comes from the server: locally it says the site folder and no commit,
  instead of guessing the environment.
- The review desk shows the game playable in the handheld straight away. The ROM is fetched and
  handed over on arrival; the player's own Play button is still the gesture that starts it, so no
  sound plays by itself. Loading on arrival costs one KV read per game viewed.
- Flags are named in words and point at their field, which is highlighted where it appears;
  matching inside the text was left out because the word lists live only in the worker.
- The URL name is checked live against the deployed `games.json` (it can lag a publish by a minute
  or two; the server's 409 `slug_taken` is still shown in the same place). The page's `slugify`
  copy is tested against the worker's.
- The concept is public (it is in the catalog and the Remix prompt), so it sits with what players
  see, not with the private fields.
- After any decision the desk opens the next waiting game and says how many are left; the ban
  dialog pre-fills a note with the title and creator, so the Bans list says what each ban was.
- Removing a live game stays out of the page (it edits the repository); a report shows the exact
  `remove_game.py` steps instead.

## 6. Polish pass

The owner's note on the second round: the buttons had descriptions under them, things were said
twice, and the copy could be tighter. The rule for this pass: say each thing once, in the place it
is needed, in as few plain words as possible.

- The decision bar is three buttons and nothing else: Reject and Reject & ban on the left,
  Approve & publish on the right. What each does is said once, in its confirm dialog (the title
  asks, the text gives the one consequence, the button names the action). Shortcut keys are in
  the `?` list, the tooltips and `aria-keyshortcuts`, not drawn inside the buttons. The bar lays
  itself out by its own width (a container query): one row wherever it fits, and on phones the
  two secondary actions share a row above a full-width Approve & publish.
- Removed where something else already said it: the home headline's counts (the tiles have
  them), the queue's "Next up" chip and "No flags" chip, the all-clear box on an unflagged game,
  the address line under the URL name (the box shows the address), the exact sent time beside
  "sent 3 hours ago" (it is the tooltip), "Never publish" inside "Only you see this", the
  report's reason restated as a heading and a sentence, the setup list's ON/OFF words beside its
  LEDs (kept for screen readers), and the always-on Admin sign-in row.
- One voice: plain, brief, sentence case, contractions, no "please"; "game" not "submission",
  "ban" not "block", "sent" for uploads; failures start "Couldn't…". Setup says what to add in
  Cloudflare in words; exact names stay only where the owner types them (`ADMIN_TOKEN`, `DB`).
- One type scale, one corner radius for boxes, 40px minimum targets, focus rings that keep each
  control's shape.

## 7. Removing a live game

Taking a game down was the one job left to the command line (`remove_game.py`, ban, push). It now
has its own tab, Library, and a Remove game button on a report.

- `DELETE /api/admin/games/<slug> { ban?, reason? }` makes what `remove_game.py --yes` makes, as one
  commit like publishing: `games.json` read from the branch head, the entry taken out by the ported
  `remove_entry` (the `removals` in `tests/admin-cases.json` keep the copies in step), every file
  under `site/games/<slug>/` listed at that commit and deleted with `sha: null` in one tree, the
  branch moved without force. Same error shapes as publishing; a slug not in the catalog is 404
  `unknown_game`, which is also what a retry after a removal that landed gets, so nothing is ever
  committed twice.
- The ban is optional and comes only after the commit landed, so a failed removal never leaves a
  ban behind; a game whose entry has no usable SHA-256 is removed anyway (`banned: false`).
- Plays and likes in D1 stay: deleting them would make a mistaken removal costlier, and the public
  pages show only catalog games anyway.
- The dialog says the consequences once (gone in about a minute, cached files for up to a day,
  plays and likes kept, only a new publish brings it back); the ban is an unticked box with the same
  prefilled note as Reject & ban. The deployed `games.json` lags the commit, so the page remembers
  what it removed for ten minutes in this tab and leaves those games out, rather than showing them
  again; after that the deployed copy is trusted.
- Locally the same route edits the served site folder, as publishing does. `remove_game.py` stays
  as the offline way; `review.py` got no remove command, because its `approve` edits the local
  checkout and a `remove` that commits on GitHub would behave unlike its neighbours.

## 8. Feedback about the site

Visitors had one way to speak up, a report about one game. A Feedback button now sits in every
public page's footer, for the site itself: a bug, a feature request, a game that won't run,
anything else.

- The button is in the footer beside "About and how to install", not in the header: the header
  nav has no room for a fourth item at 382px, and the footer is where every page already keeps
  its secondary links. It is a small key with a speech-bubble icon, 44px tall on touch screens,
  hidden until script runs (the form needs it). `feedback.js` loads on the first press, so pages
  pay nothing for it. The self-contained 404 page links to `index.html#feedback` instead, which
  opens the form there.
- The form is the report dialog's twin (same `<dialog>`, focus handling, error words, honeypot,
  thank-you state), laid out after a reference the owner supplied: the title and ×, optional
  topic pills that wrap (`aria-pressed`, the + turns into a tick), one required box, one tick box
  (on by default) for the page's address and browser details, with "What's included" showing the
  exact values, an optional email, then a divider, who reads it, and Cancel / Send feedback.
  Send stays enabled and an empty box gets an inline error, as reports do. The divider, note and
  buttons are pinned to the dialog's bottom edge, so on a phone held sideways the fields scroll
  and Send stays in reach; the form is compact enough that at 382×580 nothing scrolls.
- The context sent is the path and query without the #hash (a hash can carry anything), the
  browser's own description, the window size and whether it runs as an installed app. Nothing
  else is attached.
- `POST /api/feedback` follows `POST /api/reports` check for check, with its own limits (8 KB
  body, 2,000 characters, 5 a day per client, 100 waiting) and counter. Like reports it skips the
  word lists: feedback may need to quote what it is about. It is two KV writes per stored item
  (the item and the per-client counter), as for a report; counting by listing would have saved a
  write but spent a list operation (1,000 a day) on every refused request.
- The owner is told the topics only, in Discord and email, never the words or the email.
- The admin page lists every piece in full from one request (the list reads each item, at most
  100), so the tab never asks once per card. Done asks first, as Dismiss does, then deletes.
  Feedback is the sixth tab (`6`), with a count beside it and a fourth tile on Home. On phones
  the tabs share the row equally and, only on the narrowest screens with every count showing,
  the row scrolls sideways instead of widening the page.
- `review.py` got `feedback`, `feedback-show <id>` and `feedback-done <id> --yes`, as reports have
  `reports`, `report` and `dismiss`.

## 9. How to play, and new versions of live games

Each game uses the buttons differently, and the only hint was the game's own title screen. And a
creator could not ship a new build of a live game: the same title met a taken URL name, so the only
route was remove and re-add, which loses the game's plays and likes (D1 keys them by slug).

- **How to play** (`controls`): one optional plain line, at most 160 characters, under the
  description on the upload form ("One line on the buttons, shown under the player"). It gets the
  description's treatment on one line: hidden characters refused, blocked words rejected, crude
  language and contact details flagged. It is shown under the handheld on the game page, quietly,
  on touch screens too. Not in the player's own chrome: the start overlay is the Game Boy's
  160x144 screen, which a 160-character line would cover, and the player is also the embed.
  Existing games have none; nothing is shown then.
- **No accounts.** Anyone may send a new version of any live game; the owner reviews it exactly
  like a new game, and that review is the only gate. The upload's label step starts with "This is a
  new version of a game already on Brew Retro"; ticked, it asks which game (the live catalog by
  title) and sends its slug as `updates`. The server checks the slug is live; the usual checks all
  hold (an identical ROM is still `duplicate`, a banned one stays banned).
- **The record decides.** Publishing a record with `updates` is an update unless the body says
  `asNew: true`, so no client can publish one as a new game by accident. An update takes
  `{ updatedAt? }` and refuses `slug` and `addedAt` (it keeps both); a new game refuses `updatedAt`.
  One commit replaces the ROM and cover in the game's folder and the entry in place (a new text
  edit, `replace_entry`/`replaceEntry`), with `updatedAt` set, and deletes any old file the entry
  pointed at under another name. A ROM already in the catalog means it landed: only the clean-up
  runs. A game removed since is 404 `unknown_game` on `updates`, and the desk then offers Approve &
  publish as a new game.
- **The desk** marks an update everywhere: an Update chip on the queue card, a line under the byline
  linking the live game, a "What changes" sheet (each differing field now and new, ROM size and
  hash, both covers side by side), the kept address instead of the URL name, and **Publish
  update** with its own dialog. `review.py approve` notices `updates` too (`--updated-at`,
  `--as-new`) and prints what changes.
- **Filling the form.** An update replaces every detail with what is sent, so picking the game
  fills the form's empty fields from the live entry (a title still taken from the ROM counts as
  empty); nothing typed is overwritten.
- **Caching.** ROMs, covers and cards are cached for a day under names an update keeps, so a
  returning player would get the old ROM. Every link to one now carries `?v=` and 12 hex digits of
  the ROM's SHA-256; `games.json` is never cached, so the new address is seen at once and unchanged
  games stay cached. Battery saves are keyed by the ROM's SHA-256, so a new build starts without the
  old build's save (a new build's save layout may differ anyway).
- **Public site.** "Updated <date>" in the game's details, `dateModified` in its JSON-LD, and the
  sitemap's lastmod from `updatedAt` when there is one.
