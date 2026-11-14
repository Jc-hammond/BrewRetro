# Chromatic Hub

A community library of original Game Boy Color homebrew for the ModRetro Chromatic. Visitors
browse the games, play them in the browser, download the ROM, or copy a Codex prompt that
installs a game on their Chromatic. Anyone can submit a game on `upload.html`; submissions wait
in a private queue until you approve them from the command line. Play counts and likes are
anonymous.

It is a static site (plain HTML, CSS and ES modules, no build step) plus one Cloudflare Pages
worker, `site/_worker.js`, for the API. The owner tools need only Python 3.9.

How it all fits together: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Quick start

### Preview

```bash
python3 tools/serve.py
```

Open http://127.0.0.1:8000/ (`--port` for another port). Reloads always show your latest edits.
The local server also runs the whole API, so uploads, play counts and likes work: submissions
are kept in `.local/<id>/` and stats in `.local/stats.sqlite3` (`--pending-dir` and `--stats-db`
put them elsewhere). The local admin token is `dev-token-local-only` unless
`CHROMATIC_HUB_ADMIN_TOKEN` is set.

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

To remove one: `python3 tools/remove_game.py <slug> --dry-run`, then `--yes`. To inspect a ROM:
`python3 tools/gbrom.py game.gbc`. To check the catalog: `python3 tools/validate.py`.

### Review submissions

```bash
export CHROMATIC_HUB_URL=https://your-project.pages.dev
export CHROMATIC_HUB_ADMIN_TOKEN='the ADMIN_TOKEN secret'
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

To try the whole flow locally, run `python3 tools/serve.py`, submit a game on
http://127.0.0.1:8000/upload.html, then use `CHROMATIC_HUB_URL=http://127.0.0.1:8000
CHROMATIC_HUB_ADMIN_TOKEN=dev-token-local-only python3 tools/review.py list`. Pass `--site-dir`
to both tools to experiment on a copy of `site/`.

### Package and deploy

```bash
python3 tools/package.py
```

This validates the catalog and writes `chromatic-hub-site.zip` with the contents of `site/` at
the zip root (including `_worker.js`). It leaves out `.DS_Store`, `__pycache__/` and the
test-only `dev/` folders, and refuses to package if anything under `site/` looks like local data
or a secret. Then, in the Cloudflare dashboard: Workers & Pages → your project → Create
deployment → drop in the zip.

## One-time Cloudflare setup

On the Pages project (Settings → Bindings, and Settings → Variables and Secrets), for Production
and Preview if you use it:

1. **KV namespace binding `SUBMISSIONS`**: create a namespace under Storage & Databases → KV and
   bind it. Without it, uploads answer 503 `storage_unavailable`.
2. **D1 database binding `DB`**: create a database under Storage & Databases → D1 and bind it.
   The worker creates its tables itself. Without it, play counts and likes are hidden and
   everything else works.
3. **Secret `ADMIN_TOKEN`**, at least 16 characters, for example from
   `python3 -c "import secrets; print(secrets.token_urlsafe(32))"`. Keep a copy for
   `CHROMATIC_HUB_ADMIN_TOKEN`. Without it the admin routes answer 503 `admin_disabled`.
4. Optional **`DISCORD_WEBHOOK_URL`**: a channel webhook that announces each new submission
   (never with the contact email).
5. Redeploy so the bindings take effect.

To read the numbers, open `https://<your site>/api/stats`, or query the D1 console, for example
`SELECT slug, SUM(count) AS plays FROM play_days GROUP BY slug ORDER BY plays DESC;`.

## Tests

```bash
python3 -m unittest discover -s tests -v
```

These build their own ROMs in temporary folders and never change `site/`. The worker has browser
tests: run `python3 -m http.server 8131 --bind 127.0.0.1` at the project root and open
http://localhost:8131/tests/worker/index.html; the page title reads `PASS n/n` when all pass.

## Content rule

Original homebrew only, shared by its creator or under a license that allows it. No commercial
ROMs, no hacks of commercial games, no copyrighted characters or music. Takedown requests go to
the contact address on `about.html`.

## Credits

- [binjgb](https://github.com/binji/binjgb) Game Boy emulator by Ben Smith, MIT license
  (`site/vendor/binjgb/LICENSE`).
- Sample games by Nirmal Utwani, MIT license (`site/games/SAMPLES-LICENSE.txt`).

Chromatic Hub is a fan project. It is not affiliated with or endorsed by ModRetro, OpenAI or
Nintendo.
