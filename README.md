# Brew Retro

[![CI](https://github.com/Jc-hammond/BrewRetro/actions/workflows/ci.yml/badge.svg)](https://github.com/Jc-hammond/BrewRetro/actions/workflows/ci.yml)

A community library of original Game Boy Color homebrew for the ModRetro Chromatic, at
https://playbrewretro.com. Visitors browse the games, play them in the browser, download the ROM,
or copy a Codex prompt that installs a game on their Chromatic. Anyone can submit a game on
`upload.html`; submissions wait in a private queue until you approve them on the admin page,
https://admin.playbrewretro.com, or from the command line. Play counts and likes are anonymous.

It is a static site (plain HTML, CSS and ES modules, no build step) plus one Cloudflare Pages
worker, `site/_worker.js`, for the API and the admin page. The owner tools need only Python 3.9.

How it all fits together: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Quick start

### Preview

```bash
python3 tools/serve.py
```

Open http://127.0.0.1:8000/ (`--port` for another port). Reloads always show your latest edits.
The local server also runs the whole API, so uploads, reports, feedback, play counts and likes
work: submissions are kept in `.local/<id>/`, ROM bans in `.local/bans.json`, reports in
`.local/reports/`, feedback in `.local/feedback/` and stats in `.local/stats.sqlite3` (`--pending-dir` and `--stats-db` put them
elsewhere). The local admin token is `dev-token-local-only` unless
`BREW_RETRO_ADMIN_TOKEN` is set; the admin page is http://127.0.0.1:8000/admin/.

### Add a game

```bash
python3 tools/add_game.py ~/Downloads/star-hopper.gbc \
  --title "Star Hopper" \
  --description "Hop between asteroids and collect every star before the fuel runs out." \
  --creator "Ada Example" --creator-url https://github.com/ada-example \
  --tags arcade,platformer --license MIT --dry-run
```

Drop `--dry-run` to write it. Every check runs first: the ROM (Nintendo logo, header checksum,
Game Boy Color flag, a power-of-two size from 32 KiB to 8 MiB matching the header, a `.gbc`
name), the fields, and that neither the slug nor the ROM is already listed. The game goes to
`site/games/<slug>/` and to the top of `site/games.json`; other entries are left untouched.
Without `--cover` a placeholder cover is generated from the ROM's hash. See `--help` for
`--slug`, `--source-url`, `--concept`, `--verified` and `--added-at`.

Tags: action, adventure, arcade, platformer, puzzle, racing, rpg, shooter, sports, strategy, other.

To remove one, press **Remove** beside it under **Library** on the admin page (below): one commit,
like Approve & publish, and it can ban the ROM too. Offline, `python3 tools/remove_game.py <slug>
--dry-run`, then `--yes`, then commit and push; it prints the `review.py ban <sha256>` command that
stops the same ROM being submitted again. To inspect a ROM:
`python3 tools/gbrom.py game.gbc`. To check the catalog: `python3 tools/validate.py`.

### Review submissions

Open https://admin.playbrewretro.com and sign in with the `ADMIN_TOKEN` secret (a password
manager can keep it; you stay signed in on that browser for 7 days). **Home** says what needs
you: how many games are waiting, open reports, feedback to read, bans, today's request meter and
what is set up.
**Start reviewing** opens the review desk on the oldest waiting game: it is ready to play in the
site's own handheld (press Play), beside everything players will see and what only you see, with
anything flagged called out on top. Then, in the bar at the bottom:

- **Approve & publish** adds the game exactly as `review.py approve` would, as one commit to the
  repository (under the URL name shown, which you can change), and removes the submission.
  Cloudflare deploys the commit a minute or two later. If GitHub was busy (409) or a step failed,
  press it again: a game that already went in is never added twice.
- **Reject** deletes the submission; **Reject & ban** also refuses that exact ROM from then on
  (with a private note for the ban list).

Every action asks first; then the desk moves on to the next waiting game. Press `?` for keyboard
shortcuts. Reports shows open reports (open one for the details, the live game and Remove game;
dismiss it when dealt with); Bans lists banned ROMs and lifts bans. **Library** shows the live
games; **Remove** takes one out as one commit (it leaves the site a minute or two later; its plays
and likes are kept) and, if you tick the box, bans its ROM as well. **Feedback** shows what
visitors said about the site itself; press **Done** on one once dealt with (it is deleted).

New submissions, reports and feedback, and the daily request limit filling up, can be emailed to you (see
One-time Cloudflare setup). The same work is still possible from the command line:

```bash
export BREW_RETRO_URL=https://playbrewretro.com
export BREW_RETRO_ADMIN_TOKEN='the ADMIN_TOKEN secret'
python3 tools/review.py list
python3 tools/review.py show <id>
python3 tools/review.py approve <id> --dry-run
python3 tools/review.py approve <id>
python3 tools/review.py reject <id> --yes
```

The token is read only from the environment and never printed. `show` includes the submitter's
contact email, which is private and never written into `site/`. `fetch <id>` downloads a
submission to `.local/<id>/`. `approve` downloads it, checks the ROM against the record,
re-applies the upload rules, adds the game exactly as `add_game.py` would, and only then deletes
it from the server (`--keep-remote` keeps it; `--slug` and `--added-at` as for `add_game.py`).
`review.py` refuses plain `http://` except for localhost, never follows redirects, and times out
after 30 seconds (`--timeout`).

**Flagged submissions.** The server refuses text with slurs, explicit sexual terms or the worst
profanity (`content_rejected`), and links that are not `https://`. Milder things are accepted but
flagged for you: crude language, a title that looks like a commercial game or publisher, an email
address or phone number in the description, a link to an IP address, a look-alike (punycode)
domain or a link shortener. `list` shows how many flags each submission has; `show <id>` lists
them with a short checklist (play it; the cover is fine; the text is fine; the links go where they
say; it is the uploader's own work). The word lists live only in `site/_worker.js`, between the
`MODERATION:BEGIN` and `MODERATION:END` lines; edit them there (lowercase, in the matcher's
normal form, which `tests/test_moderation.py` checks) and redeploy.

**Bans.** `reject <id> --yes --ban [--reason TEXT]` deletes a submission and bans its ROM's
SHA-256, so the same file is refused with `rom_banned` from then on. `bans` lists them,
`ban <sha256> [--reason TEXT]` adds one (for example after `remove_game.py`), and
`unban <sha256> --yes` lifts one.

**Reports.** Visitors can report a game from its page (it doesn't work, it isn't the uploader's
own work, it's offensive, something else). `reports` lists the open ones, oldest first;
`report <id>` shows one, including the reporter's email if they left one (private, never
published); `dismiss <id> --yes` deletes it once dealt with. To take a game down, press Remove
game on the report (or Remove under Library); without the admin page, run `remove_game.py`, ban
its ROM, commit and push.

**Feedback.** Every public page has a **Feedback** button in its footer (the 404 page links to it
on the library): a bug, a feature request, a game that won't run or anything else about the site,
with the page's address and browser details if the visitor leaves that ticked, and an optional
email for a reply. `feedback` lists it all, oldest first; `feedback-show <id>` shows one in full
(the email is private, never published); `feedback-done <id> --yes` deletes one once dealt with.
Feedback is not checked against the word lists, as reports aren't.

To try the whole flow locally, run `python3 tools/serve.py`, submit a game on
http://127.0.0.1:8000/upload.html, then use `BREW_RETRO_URL=http://127.0.0.1:8000
BREW_RETRO_ADMIN_TOKEN=dev-token-local-only python3 tools/review.py list`. Pass `--site-dir`
to both tools to experiment on a copy of `site/`.

### Deploy

Pushing to `main` on GitHub deploys the site. Cloudflare Pages is connected to the repository
and runs this on every push:

```bash
python3 tools/package.py --dir dist
```

It validates the catalog and writes the contents of `site/` to `dist/` (including
`_worker.js`, `_routes.json`, `_headers` and the admin page), leaving out `.DS_Store`, `__pycache__/` and the test-only `dev/` folders, and
refusing if anything under `site/` looks like local data or a secret. A catalog that does not
validate fails the build, so the previous version stays live. Watch a build under Workers & Pages
→ the project → Deployments.

So approving a game is **Approve & publish** on the admin page (which makes the commit), or:
`review.py approve`, preview it locally, commit, push.

For a manual deploy without Git, `python3 tools/package.py` writes the same files as
`brew-retro-site.zip`, which a drag-and-drop Pages project accepts under Create deployment.

## One-time Cloudflare setup

The Pages project is created from the GitHub repository (Workers & Pages → Create → Pages →
Import an existing Git repository) with build command `python3 tools/package.py --dir dist` and
build output directory `dist`. Then, on the project (Settings → Bindings, and Settings →
Variables and Secrets), for Production and Preview if you use it:

1. **KV namespace binding `SUBMISSIONS`**: create a namespace under Storage & Databases → KV and
   bind it. Without it, uploads answer 503 `storage_unavailable`.
2. **D1 database binding `DB`**: create a database under Storage & Databases → D1 and bind it.
   The worker creates its tables itself. Without it, play counts and likes are hidden, the admin
   page's request meter is off, no email is sent, and everything else works.
3. **Secret `ADMIN_TOKEN`**, at least 16 characters, for example from
   `python3 -c "import secrets; print(secrets.token_urlsafe(32))"`. Keep a copy in your password
   manager (and in `BREW_RETRO_ADMIN_TOKEN` for `review.py`). Without it the admin routes answer
   503 `admin_disabled`. Changing it signs every browser out of the admin page.
4. **Custom domains** `playbrewretro.com` and `admin.playbrewretro.com` (Custom domains tab), and
   the plain variable **`ADMIN_HOST`** = `admin.playbrewretro.com`, so the admin page and its
   sign-in exist only there.
5. **Publishing** (and removing) from the admin page: a fine-grained GitHub token for this repository only with
   Contents: Read and write, as secret **`GITHUB_TOKEN`**, and plain variable **`GITHUB_REPO`** =
   `Jc-hammond/BrewRetro` (and **`GITHUB_BRANCH`** if it isn't `main`). Without them the page
   still reviews and rejects, and says publishing isn't set up (Remove is off too).
6. **Email** (optional, all four or none): secret **`EMAIL_API_TOKEN`** (the provider's API key)
   and plain variables **`EMAIL_API_URL`** (for Resend `https://api.resend.com/emails`; Cloudflare
   Email Service, a paid feature, is
   `https://api.cloudflare.com/client/v4/accounts/<account id>/email/sending/send`),
   **`ALERT_EMAIL_TO`** and **`ALERT_EMAIL_FROM`** (a sender the provider has verified). You get
   an email for each submission, report and piece of feedback (at most 30 a day) and when the
   free plan's 100,000 daily requests are 50%, 80% and 100% used.
7. Optional **`DISCORD_WEBHOOK_URL`**: a channel webhook that announces each new submission,
   report and piece of feedback (never with a contact email, a report's details or feedback's words).
8. Redeploy so the bindings take effect.

`site/_routes.json` makes only `/api/*` and the admin page run the worker, so browsing and playing
do not count against the daily limit; add any new worker route to it.

To read the numbers, open https://playbrewretro.com/api/stats, or query the D1 console, for example
`SELECT slug, SUM(count) AS plays FROM play_days GROUP BY slug ORDER BY plays DESC;`.

## Tests

```bash
python3 -m unittest discover -s tests -v
```

These build their own ROMs in temporary folders and never change `site/`. The worker has browser
tests: run `python3 -m http.server 8131 --bind 127.0.0.1` at the project root and open
http://localhost:8131/tests/worker/index.html; the page title reads `PASS n/n` when all pass.
`tests/moderation-cases.json` holds text cases (with harmless placeholder words) that both the
worker tests and the Python tests run, so the two copies of the word matcher cannot drift;
`tests/admin-cases.json` does the same for publishing (the exact `games.json` text and files a
submission must become), removing (the `games.json` text a removal leaves) and the sign-in cookie.

## Content rule

Original homebrew only, shared by its creator or under a license that allows it. No commercial
ROMs, no hacks of commercial games, no copyrighted characters or music. Takedown requests go to
the contact address on `about.html`.

## Credits

- [binjgb](https://github.com/binji/binjgb) Game Boy emulator by Ben Smith, MIT license
  (`site/vendor/binjgb/LICENSE`).
- Sample games by Nirmal Utwani, MIT license (`site/games/SAMPLES-LICENSE.txt`).

Brew Retro is a fan project. It is not affiliated with or endorsed by ModRetro, OpenAI or
Nintendo.

## License

The code is source-available for reference only; all rights reserved. See [LICENSE](LICENSE).
The homebrew games in the catalog belong to their creators and keep their own licenses.
