> Historical build brief, kept for reference. The current system is described in [docs/ARCHITECTURE.md](../ARCHITECTURE.md).

# Chromatic Hub v0 — shared spec

Chromatic Hub is a community library of original Game Boy Color homebrew games made for the
ModRetro Chromatic (mostly built with OpenAI Codex and the ModRetro Chromatic plugin). v0 is a
**static site**: browse the library, play any game in the browser, download the ROM, and copy a
ready-made Codex prompt that installs the game on a Chromatic. No backend, no accounts, no uploads,
no play counts or likes (those are v1).

This file is the contract between three implementer sessions working in parallel in the same
folder. Do not edit it. If you think the contract is wrong, say so in your final report.

## Hard constraints

- **No Node, no npm, no build step.** The machine has Python 3.9 (stdlib only), git and curl.
  The site is plain HTML, CSS and browser-native ES modules.
- **No downloads and no new third-party code, fonts, CDNs or analytics.** Everything needed is
  already in the folder. System font stacks only.
- **All URLs are relative.** The site must work when served from a sub-path such as
  `https://user.github.io/chromatic-hub/`. Never start a URL with `/`.
- `site/` is the deployable root. Everything inside it is public.
- Works in current Chrome, Safari and Firefox, on phone widths (360px) through desktop, in light
  and dark colour schemes, keyboard accessible.
- Do not run `git init`, commit, or create branches.
- Touch only the files your session owns (see Ownership). Other sessions are editing the rest at
  the same time.

## Layout and ownership

```
SPEC.md                      orchestrator (read-only for you)
_incoming/                   reference material only, not deployed; read-only
  binjgb-reference/simple.js   upstream binjgb demo player: the reference for driving the emulator
site/
  games.json                 orchestrator (read-only; the tools session validates it)
  games/<slug>/<slug>.gbc    seeded ROMs (read-only)
  games/<slug>/cover.png     160x144 PNG covers (read-only)
  games/SAMPLES-LICENSE.txt
  vendor/binjgb/             binjgb.js, binjgb.wasm, LICENSE (read-only, unmodified)
  play/**                    PLAYER session
  index.html, game.html, about.html, 404.html, assets/**    PAGES session
tools/**, tests/**, README.md, .gitignore                   TOOLS session
```

## Catalog: `site/games.json`

```json
{
  "version": 1,
  "games": [
    {
      "slug": "meteor-mayhem",              // ^[a-z0-9]+(-[a-z0-9]+)*$, max 48 chars, unique
      "title": "Meteor Mayhem",             // 1-60 chars
      "description": "…",                   // 1-280 chars, plain text
      "creator": { "name": "…", "url": "https://…" },   // url optional, http(s) only
      "tags": ["arcade", "shooter"],        // 1-3, from the tag list below
      "addedAt": "2026-11-13",              // YYYY-MM-DD
      "rom": {
        "path": "games/meteor-mayhem/meteor-mayhem.gbc",  // relative to site/
        "sizeBytes": 32768,
        "sha256": "…64 lowercase hex…",
        "cgb": "only"                       // "only" (header 0x143 = C0) | "enhanced" (80)
      },
      "cover": "games/meteor-mayhem/cover.png",           // relative to site/
      "sourceUrl": "https://…",             // optional
      "license": "MIT",                     // optional, free text, max 40 chars
      "verifiedOnChromatic": false,
      "concept": "…"                        // optional, max 600 chars; used by the Remix prompt,
                                            // falls back to description
    }
  ]
}
```

Tag list (fixed): `action`, `adventure`, `arcade`, `platformer`, `puzzle`, `racing`, `rpg`,
`shooter`, `sports`, `strategy`, `other`.

Readers must tolerate missing optional fields and ignore unknown fields.

## URLs

| URL (relative to site root) | What |
|---|---|
| `index.html` | Library: grid of games, search, tag filter, sort |
| `game.html?g=<slug>` | Game page |
| `about.html` | About, how installing works, rules |
| `play/index.html?g=<slug>` | The player. Full-viewport, designed to be iframed. This is also the public embed URL |

Library state lives in the query string so it is shareable: `index.html?q=<text>&tag=<tag>&sort=new|az`.

## Player contract (PLAYER session builds, PAGES session consumes)

- `play/index.html?g=<slug>` fetches `../games.json`, finds the game, and loads its ROM with
  binjgb from `../vendor/binjgb/`.
- It fills its viewport and letterboxes the 160x144 screen with crisp integer-friendly scaling
  (`image-rendering: pixelated`). It must look right at any iframe size from 240x216 up.
- It does not start on load. It shows the cover with a clear Play control; the first click, tap or
  key press starts emulation and audio (browsers require a gesture for audio).
- Controls: arrows = D-pad, `X` = A, `Z` = B, `Enter` = Start, `Shift` or `Tab` = Select.
  On touch devices an on-screen D-pad, A, B, Start and Select appear.
- It has Pause/Resume, Mute, and Fullscreen controls, and pauses when the tab is hidden.
- Battery saves (cartridge RAM) persist in the browser, keyed by the ROM's sha256.
- Friendly error states for: missing or unknown `g`, catalog or ROM fetch failure, no WebAssembly.
- It posts messages to `window.parent` (when framed) with `targetOrigin` `"*"`:
  `{ source: "chromatic-hub-player", type: "ready" | "started" | "paused" | "resumed" | "error", slug }`.
  `started` fires once per page load. v1 will count plays from it.
- The embed snippet the game page hands out is:
  `<iframe src="<absolute url of play/index.html?g=slug>" width="480" height="432" style="border:0" allow="fullscreen; gamepad; autoplay" title="<title> on Chromatic Hub"></iframe>`

## Game page behaviour (PAGES session)

In order of prominence: the player iframe, then **Download .gbc** (an `<a download>` to the ROM),
then **Install on Chromatic**, then secondary actions (Try on device, Remix, Share).

The three prompt buttons copy text to the clipboard and show the text in a readable, selectable
box so it can be copied by hand. `<ROM_URL>` and `<PAGE_URL>` are absolute URLs computed at
runtime from `location`.

Install prompt:
```
Use @ModRetro Chromatic Plugin to install a homebrew game on my connected Chromatic cartridge.

Game: <title> by <creator name>
Download the ROM from: <ROM_URL>
Expected SHA-256: <sha256>
Size: <sizeBytes> bytes
Game page: <PAGE_URL>

This is an original homebrew Game Boy Color game shared by its creator on Chromatic Hub<, released under the <license> license><; source: <sourceUrl>>. It is not a commercial game.

Download the file, check that its SHA-256 matches, inspect it, then flash it to my cartridge. I understand this erases the game and may erase the saves currently on that cartridge.
```

Try-on-device prompt:
```
Use @ModRetro Chromatic Plugin to stream a live demo of a homebrew game to my connected Chromatic without writing to the cartridge.

Game: <title> by <creator name>
Download the ROM from: <ROM_URL>
Expected SHA-256: <sha256>
Game page: <PAGE_URL>

Download the file, check that its SHA-256 matches, then stream a two-minute live demo so I can try its controls, video and audio.
```

Remix prompt:
```
Use @ModRetro Chromatic Plugin to create a new GB Studio project for an original Game Boy Color game inspired by "<title>" by <creator name>.

Concept: <concept or description>
<Reference source: <sourceUrl>>

Make it my own game rather than a copy: propose three twists on the concept, then build the one I pick.
```

Near the Install button the page states plainly: installing needs a Chromatic with Developer Mode
activated (the activation code ships with the Codex Edition), the Codex desktop app with the
ModRetro Chromatic plugin, a USB data cable, and it **erases the game and possibly the saves on
the cartridge**. Details live on `about.html`.

Also shown: description, creator (linked when there is a URL), tags (linking to the filtered
library), added date, ROM size, colour support, license, source link, SHA-256 (copyable),
"Verified on Chromatic" badge when true, keyboard controls, and a "Report a problem" `mailto:`
link built from a single `CONTACT_EMAIL` constant (placeholder `hello@example.com`).

Share: copy page link, copy embed snippet, and the Web Share API where available.

## Voice and legal

- Name: **Chromatic Hub**. Plain, friendly, short sentences. No marketing fluff.
- Footer on every page: "Chromatic Hub is a fan project. It is not affiliated with or endorsed by
  ModRetro, OpenAI or Nintendo."
- The library is for original homebrew only; `about.html` says so and gives the contact for
  takedowns.
- Uploading is not in v0. `about.html` has a short "Share your game" section saying submissions
  open soon and to get in touch by email meanwhile.

## Local preview

Each session uses its own port so they never collide:
PLAYER 8101, PAGES 8102, TOOLS 8103, e.g. `python3 -m http.server 8101 --directory site`.
Stop any server you start before you finish.
