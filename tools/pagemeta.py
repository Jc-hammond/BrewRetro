"""Game pages for link previews and search engines, and the sitemap.

A game page (game.html?g=<slug>) is built in the browser, but link previews and search engines
read the HTML without running its scripts. So the worker (site/_worker.js, "Game page previews")
writes the game's own title, description, canonical address, link-preview tags and schema.org
data into the page's <head> before sending it: everything between the page-meta comments in
site/game.html is replaced. This module is the local copy for tools/serve.py, and also makes the
sitemap that package.py writes. tests/page-meta-cases.json holds heads that both copies must
produce byte for byte.
"""

import json
import re
from typing import Any, List, Optional, Tuple
from urllib.parse import quote
from xml.sax.saxutils import escape as xml_escape

from cards import CARD_HEIGHT, CARD_WIDTH, card_path
from rules import PUBLIC_ORIGIN, asset_version, is_valid_slug

# Must match PAGE_META_BEGIN / PAGE_META_END in site/_worker.js and the comments in site/game.html.
PAGE_META_BEGIN = "<!-- page-meta -->"
PAGE_META_END = "<!-- /page-meta -->"
# Cloudflare Pages serves game.html at /game too (and redirects /game.html there when no worker
# answers), so the worker answers both.
GAME_PAGE_PATHS = ("/game.html", "/game")
GAME_PAGE_FILE = "game.html"
SITEMAP = "sitemap.xml"
# The other pages in the sitemap. Pages serves about.html at /about and redirects /about.html
# there, so these are the addresses that answer without a redirect.
SITEMAP_PAGES = ("/", "/about", "/upload")

_ESCAPES = {"&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"}
_DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
# Characters that could end the <script> element or confuse an HTML parser, as JSON escapes.
_SCRIPT_ESCAPES = {"<": "\\u003c", ">": "\\u003e", "&": "\\u0026", "\u2028": "\\u2028", "\u2029": "\\u2029"}


def escape_html(text: Any) -> str:
    """As the worker's escapeHtml: & < > " ' as entities."""
    return "".join(_ESCAPES.get(c, c) for c in str(text))


def tag_label(tag: str) -> str:
    """As tagLabel in site/assets/js/format.js."""
    return "RPG" if tag == "rpg" else tag[:1].upper() + tag[1:]


def game_page_url(slug: str) -> str:
    return f"{PUBLIC_ORIGIN}/game.html?g={quote(slug, safe='')}"


def is_listable(game: Any) -> bool:
    """An entry with what a head needs; anything else is treated as an unknown game."""
    creator = game.get("creator") if isinstance(game, dict) else None
    return (isinstance(game, dict) and is_valid_slug(game.get("slug"))
            and isinstance(game.get("title"), str) and game["title"] != ""
            and isinstance(game.get("description", ""), str)
            and isinstance(creator, dict) and isinstance(creator.get("name"), str))


def find_game(games: Any, slug: str) -> Optional[dict]:
    if not isinstance(games, list):
        return None
    for game in games:
        if isinstance(game, dict) and game.get("slug") == slug:
            return game if is_listable(game) else None
    return None


def script_json(value: Any) -> str:
    """JSON for inside a <script> element: compact, as JSON.stringify writes it, with the
    characters that could close the element escaped."""
    text = json.dumps(value, ensure_ascii=False, separators=(",", ":"))
    return "".join(_SCRIPT_ESCAPES.get(c, c) for c in text)


def game_head(game: dict) -> str:
    """The lines that go between the page-meta comments for one game (the worker's gameHead)."""
    title = game["title"]
    creator = game["creator"]
    name = f"{title} by {creator['name']}"
    # Exactly what game.js sets once it runs, so the two never disagree.
    description = game.get("description") or f"{title}, a homebrew Game Boy Color game on Brew Retro."
    url = game_page_url(game["slug"])
    # The card is redrawn when an update brings a new cover, under the same name; the ROM's hash in
    # the address makes previews fetch the new one (as the site does for ROMs and covers).
    image = f"{PUBLIC_ORIGIN}/{card_path(quote(game['slug'], safe=''))}{asset_version(game)}"
    author = {"@type": "Person", "name": creator["name"]}
    if isinstance(creator.get("url"), str) and re.match(r"^https?://", creator["url"]):
        author["url"] = creator["url"]
    data = {"@context": "https://schema.org", "@type": "VideoGame", "name": title,
            "description": description, "url": url, "image": image, "author": author,
            "gamePlatform": "Game Boy Color"}
    tags = [tag_label(t) for t in game.get("tags") or [] if isinstance(t, str) and t]
    if tags:
        data["genre"] = tags
    if isinstance(game.get("addedAt"), str) and _DATE_RE.match(game["addedAt"]):
        data["datePublished"] = game["addedAt"]
    if isinstance(game.get("updatedAt"), str) and _DATE_RE.match(game["updatedAt"]):
        data["dateModified"] = game["updatedAt"]

    def meta(attr: str, key: str, value: Any) -> str:
        return f'  <meta {attr}="{key}" content="{escape_html(value)}">'

    return "\n".join([
        f"  <title>{escape_html(name)} — Brew Retro</title>",
        meta("name", "description", description),
        f'  <link rel="canonical" href="{escape_html(url)}">',
        meta("property", "og:site_name", "Brew Retro"),
        meta("property", "og:type", "website"),
        meta("property", "og:title", name),
        meta("property", "og:description", description),
        meta("property", "og:url", url),
        meta("property", "og:image", image),
        meta("property", "og:image:width", CARD_WIDTH),
        meta("property", "og:image:height", CARD_HEIGHT),
        meta("property", "og:image:alt", f"The cover of {title}, on a cartridge"),
        meta("name", "twitter:card", "summary_large_image"),
        f'  <script type="application/ld+json">{script_json(data)}</script>',
    ])


def inject_head(template: str, head: str) -> Optional[str]:
    """The page with its page-meta block replaced by `head`, or None when it has no such block."""
    start = template.find(PAGE_META_BEGIN)
    end = template.find(PAGE_META_END, start + len(PAGE_META_BEGIN)) if start >= 0 else -1
    if end < 0:
        return None
    return template[:start] + PAGE_META_BEGIN + "\n" + head + "\n  " + template[end:]


def render_game_page(template: str, games: Any, slug: str) -> Tuple[str, bool]:
    """(the page, whether it names a known game). An unknown game, or a page without the
    page-meta block, gets the page unchanged, with its site-wide tags."""
    game = find_game(games, slug)
    if game is None:
        return template, False
    page = inject_head(template, game_head(game))
    return (template, False) if page is None else (page, True)


def last_changed(game: dict) -> Optional[str]:
    """When a game's page last changed: its updatedAt when it has one, else its addedAt."""
    for key in ("updatedAt", "addedAt"):
        value = game.get(key)
        if isinstance(value, str) and _DATE_RE.match(value):
            return value
    return None


def sitemap_xml(games: List[dict]) -> str:
    """The sitemap: the home, About and Upload pages, then every game with its updatedAt (else its
    addedAt) as lastmod (the home page takes the newest, as that is when its list last changed)."""
    listed = [g for g in games if is_listable(g)]
    dates = [d for d in map(last_changed, listed) if d]
    newest = max(dates) if dates else None
    lines = ['<?xml version="1.0" encoding="UTF-8"?>',
             '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">']

    def url(loc: str, lastmod: Optional[str]) -> None:
        extra = f"<lastmod>{lastmod}</lastmod>" if lastmod else ""
        lines.append(f"  <url><loc>{xml_escape(loc)}</loc>{extra}</url>")

    for path in SITEMAP_PAGES:
        url(PUBLIC_ORIGIN + path, newest if path == "/" else None)
    for g in listed:
        url(game_page_url(g["slug"]), last_changed(g))
    lines.append("</urlset>")
    return "\n".join(lines) + "\n"
