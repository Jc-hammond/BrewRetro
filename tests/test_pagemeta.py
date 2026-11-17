"""Link previews and search engines: the game page's <head> (pagemeta.py, the local copy of the
worker's), the sitemap, the cards (cards.py), the static tags on the real pages, robots.txt, and
serve.py's local copy of what the worker and the build add."""

import json
import os
import re
import shutil
import unittest
import xml.etree.ElementTree as ET

from apihelpers import ApiServerCase
from helpers import REAL_SITE, ROOT, make_entry, make_png, make_rom, read_bytes, write_site

import cards
import pagemeta
from pngutil import decode_png, png_size
from rules import PUBLIC_ORIGIN

CASES_PATH = os.path.join(ROOT, "tests", "page-meta-cases.json")
WORKER = os.path.join(REAL_SITE, "_worker.js")


def load_cases():
    with open(CASES_PATH, encoding="utf-8") as f:
        return json.load(f)


def read_text(path):
    with open(path, encoding="utf-8") as f:
        return f.read()


def head_of(html):
    return html[:html.index("</head>")]


def meta_content(html, attr, key):
    m = re.search(rf'<meta {attr}="{re.escape(key)}" content="([^"]*)">', html)
    return m.group(1) if m else None


class SharedCaseTests(unittest.TestCase):
    """tests/page-meta-cases.json: tests/worker/pages.test.js runs the same cases on the worker."""

    def setUp(self):
        self.cases = load_cases()

    def test_heads_and_pages_match_the_shared_cases(self):
        for case in self.cases["cases"]:
            with self.subTest(case=case["name"]):
                game = next(g for g in self.cases["games"] if g["slug"] == case["slug"])
                self.assertEqual(pagemeta.game_head(game), case["head"])
                self.assertEqual(pagemeta.render_game_page(self.cases["template"], self.cases["games"], case["slug"]),
                                 (case["page"], True))

    def test_unknown_slugs_leave_the_page_unchanged(self):
        for slug in self.cases["unknown"]:
            self.assertEqual(pagemeta.render_game_page(self.cases["template"], self.cases["games"], slug),
                             (self.cases["template"], False), slug)
        self.assertEqual(pagemeta.render_game_page("<title>x</title>", self.cases["games"], "star-hopper"),
                         ("<title>x</title>", False), "no page-meta block")

    def test_hostile_text_cannot_leave_its_attribute_or_script(self):
        case = next(c for c in self.cases["cases"] if c["slug"] == "hostile")
        game = next(g for g in self.cases["games"] if g["slug"] == "hostile")
        self.assertNotIn("<script>alert", case["page"])
        self.assertNotIn("<img", case["page"])
        ld = re.search(r'<script type="application/ld\+json">(.*?)</script>', case["page"], re.S).group(1)
        data = json.loads(ld)
        self.assertEqual(data["name"], game["title"])
        self.assertEqual(data["description"], game["description"])
        self.assertNotIn("url", data["author"], "only http(s) creator links")

    def test_the_worker_keeps_the_same_constants(self):
        worker = read_text(WORKER)
        self.assertIn(f"export const PUBLIC_ORIGIN = '{PUBLIC_ORIGIN}';", worker)
        self.assertIn(f"export const PAGE_META_BEGIN = '{pagemeta.PAGE_META_BEGIN}';", worker)
        self.assertIn(f"export const PAGE_META_END = '{pagemeta.PAGE_META_END}';", worker)
        self.assertIn(f"const CARD_WIDTH = {cards.CARD_WIDTH};", worker)
        # The `?v=` on ROM, cover and card addresses, in every copy that builds one.
        import rules
        self.assertIn(f"const ASSET_VERSION_LENGTH = {rules.ASSET_VERSION_LENGTH};", worker)
        for rel in (("assets", "js", "contract.js"), ("play", "config.js")):
            self.assertIn(f"export const ASSET_VERSION_LENGTH = {rules.ASSET_VERSION_LENGTH};",
                          read_text(os.path.join(REAL_SITE, *rel)), rel)
        self.assertIn(f"const CARD_HEIGHT = {cards.CARD_HEIGHT};", worker)


class SitemapTests(unittest.TestCase):
    NS = "{http://www.sitemaps.org/schemas/sitemap/0.9}"

    def test_pages_then_games_with_their_dates(self):
        games = [make_entry("b-game", make_rom(seed=1), addedAt="2026-11-03"),
                 make_entry("a-game", make_rom(seed=2), addedAt="2026-11-09"),
                 {"slug": "Not Valid", "title": "x", "creator": {"name": "y"}}]
        root = ET.fromstring(pagemeta.sitemap_xml(games))
        rows = [(u.find(self.NS + "loc").text, getattr(u.find(self.NS + "lastmod"), "text", None))
                for u in root.findall(self.NS + "url")]
        self.assertEqual(rows, [
            (f"{PUBLIC_ORIGIN}/", "2026-11-09"),
            (f"{PUBLIC_ORIGIN}/about", None),
            (f"{PUBLIC_ORIGIN}/upload", None),
            (f"{PUBLIC_ORIGIN}/game.html?g=b-game", "2026-11-03"),
            (f"{PUBLIC_ORIGIN}/game.html?g=a-game", "2026-11-09"),
        ])

    def test_an_update_dates_its_page_and_the_home_page(self):
        games = [make_entry("b-game", make_rom(seed=1), addedAt="2026-11-03", updatedAt="2026-11-20"),
                 make_entry("a-game", make_rom(seed=2), addedAt="2026-11-09")]
        text = pagemeta.sitemap_xml(games)
        self.assertIn(f"<loc>{PUBLIC_ORIGIN}/</loc><lastmod>2026-11-20</lastmod>", text)
        self.assertIn(f"<loc>{PUBLIC_ORIGIN}/game.html?g=b-game</loc><lastmod>2026-11-20</lastmod>", text)
        self.assertIn(f"<loc>{PUBLIC_ORIGIN}/game.html?g=a-game</loc><lastmod>2026-11-09</lastmod>", text)

    def test_empty_catalog(self):
        text = pagemeta.sitemap_xml([])
        self.assertTrue(text.startswith('<?xml version="1.0" encoding="UTF-8"?>\n'))
        self.assertIn(f"<url><loc>{PUBLIC_ORIGIN}/</loc></url>", text)

    def test_real_catalog_lists_every_game(self):
        games = json.loads(read_text(os.path.join(REAL_SITE, "games.json")))["games"]
        text = pagemeta.sitemap_xml(games)
        for g in games:
            self.assertIn(f"<loc>{PUBLIC_ORIGIN}/game.html?g={g['slug']}</loc><lastmod>{g['addedAt']}</lastmod>", text)


class CardTests(unittest.TestCase):
    def test_game_card_scales_the_cover_into_a_cartridge(self):
        data = cards.game_card(make_png(colour=(250, 20, 20)), "x")
        self.assertEqual(png_size(data), (1200, 630))
        width, _, px = decode_png(data)

        def at(x, y):
            i = (y * width + x) * 4
            return tuple(px[i:i + 3])

        # The cover fills the label, 480 x 432 from (105, 111).
        self.assertEqual(at(105, 111), (250, 20, 20))
        self.assertEqual(at(584, 542), (250, 20, 20))
        self.assertNotEqual(at(104, 111), (250, 20, 20))
        self.assertEqual(at(5, 5), cards.PAGE)
        self.assertEqual(data, cards.game_card(make_png(colour=(250, 20, 20)), "x"), "the same every time")

    def test_an_unreadable_cover_still_gets_a_card(self):
        for cover in (None, b"not a png", make_png(400, 400)):
            data = cards.game_card(cover, "odd-one")
            self.assertEqual(png_size(data), (1200, 630))
        width, _, px = decode_png(cards.game_card(None, "odd-one"))
        i = (300 * width + 300) * 4
        self.assertEqual(tuple(px[i:i + 3]), cards.SCREEN, "a blank screen")

    def test_cartridge_colour_follows_cart_tint(self):
        red = bytes([230, 30, 30, 255]) * 100
        r, g, b = cards.shell_from_pixels(red)
        self.assertGreater(r, g + 60)
        self.assertIsNone(cards.shell_from_pixels(bytes([5, 5, 5, 255]) * 100), "too little colour")
        self.assertIn(cards.fallback_shell("pocket-snake"), cards.SHELLS)
        # fallbackShell in cart-tint.js: n = n * 31 + code point, unsigned 32-bit, then n % 5.
        n = 0
        for ch in "meteor-mayhem":
            n = (n * 31 + ord(ch)) % 2 ** 32
        self.assertEqual(cards.fallback_shell("meteor-mayhem"), cards.SHELLS[n % 5])
        self.assertEqual(cards.darker((255, 255, 255), 0.30), (158, 158, 158))  # oklab mix: 0.343 of the linear light

    def test_game_card_for_never_reads_outside_the_site(self):
        site = os.path.join(ROOT, "site")
        outside = cards.game_card_for(site, {"slug": "x", "cover": "../README.md"})
        self.assertEqual(outside, cards.game_card(None, "x"))

    def test_committed_site_card_is_current(self):
        path = os.path.join(REAL_SITE, *cards.SITE_CARD.split("/"))
        self.assertEqual(read_bytes(path), cards.site_card(), "run python3 tools/cards.py")
        self.assertEqual(png_size(read_bytes(path)), (1200, 630))


class RealPagesTests(unittest.TestCase):
    """The static tags on the real pages, and the page-meta block in game.html."""

    PAGES = {"index.html": "/", "about.html": "/about", "upload.html": "/upload"}

    def test_static_pages_carry_absolute_preview_tags(self):
        for name, path in self.PAGES.items():
            with self.subTest(page=name):
                head = head_of(read_text(os.path.join(REAL_SITE, name)))
                self.assertIn(f'<link rel="canonical" href="{PUBLIC_ORIGIN}{path}">', head)
                self.assertEqual(meta_content(head, "property", "og:url"), PUBLIC_ORIGIN + path)
                self.assertEqual(meta_content(head, "property", "og:image"), f"{PUBLIC_ORIGIN}/{cards.SITE_CARD}")
                self.assertEqual(meta_content(head, "property", "og:image:width"), "1200")
                self.assertEqual(meta_content(head, "property", "og:image:height"), "630")
                self.assertTrue(meta_content(head, "property", "og:image:alt"))
                self.assertEqual(meta_content(head, "property", "og:type"), "website")
                self.assertTrue(meta_content(head, "property", "og:title"))
                self.assertEqual(meta_content(head, "property", "og:description"), meta_content(head, "name", "description"))
                self.assertEqual(meta_content(head, "name", "twitter:card"), "summary_large_image")
                self.assertEqual(head.count("og:title"), 1)

    def test_game_html_has_one_page_meta_block_with_the_site_wide_tags(self):
        html = read_text(os.path.join(REAL_SITE, "game.html"))
        head = head_of(html)
        self.assertEqual(html.count(pagemeta.PAGE_META_BEGIN), 1)
        self.assertEqual(html.count(pagemeta.PAGE_META_END), 1)
        start, end = head.index(pagemeta.PAGE_META_BEGIN), head.index(pagemeta.PAGE_META_END)
        block = head[start:end]
        self.assertLess(start, end)
        self.assertIn("<title>", block, "the title is inside the block, so it is replaced, not doubled")
        self.assertNotIn("<title>", head[:start] + head[end:])
        self.assertEqual(meta_content(block, "property", "og:image"), f"{PUBLIC_ORIGIN}/{cards.SITE_CARD}")
        self.assertEqual(meta_content(block, "property", "og:url"), f"{PUBLIC_ORIGIN}/")
        self.assertIn('content="A homebrew Game Boy Color game on Brew Retro."', block)

    def test_every_real_game_renders(self):
        html = read_text(os.path.join(REAL_SITE, "game.html"))
        games = json.loads(read_text(os.path.join(REAL_SITE, "games.json")))["games"]
        for g in games:
            page, known = pagemeta.render_game_page(html, games, g["slug"])
            self.assertTrue(known, g["slug"])
            head = head_of(page)
            self.assertEqual(head.count("<title>"), 1)
            self.assertIn(f'<link rel="canonical" href="{PUBLIC_ORIGIN}/game.html?g={g["slug"]}">', head)
            # The ROM's hash in the card address, so an update's new card is fetched again.
            self.assertEqual(meta_content(head, "property", "og:image"),
                             f"{PUBLIC_ORIGIN}/cards/{g['slug']}.png?v={g['rom']['sha256'][:12]}")
            self.assertEqual(page[len(head):], html[html.index("</head>"):], "only the head changes")

    def test_robots_txt(self):
        text = read_text(os.path.join(REAL_SITE, "robots.txt"))
        lines = [line.strip() for line in text.splitlines() if line.strip() and not line.startswith("#")]
        self.assertEqual(lines, ["User-agent: *", "Disallow: /admin/", "Disallow: /api/",
                                 f"Sitemap: {PUBLIC_ORIGIN}/{pagemeta.SITEMAP}"])

    def test_the_build_files_are_not_in_the_site_folder(self):
        self.assertFalse(os.path.exists(os.path.join(REAL_SITE, pagemeta.SITEMAP)))
        self.assertFalse(os.path.exists(os.path.join(REAL_SITE, "cards")))


class ServeMirrorTests(ApiServerCase):
    """serve.py answers what the worker and the build add: the game page, cards, the sitemap."""

    admin_host = "admin.localhost"

    def setUp(self):
        super().setUp()
        shutil.copyfile(os.path.join(REAL_SITE, "game.html"), os.path.join(self.site, "game.html"))
        shutil.copyfile(os.path.join(REAL_SITE, "robots.txt"), os.path.join(self.site, "robots.txt"))
        self.template = read_text(os.path.join(self.site, "game.html"))
        self.games = json.loads(read_text(os.path.join(self.site, "games.json")))["games"]

    def test_game_page_with_the_games_head_at_both_addresses(self):
        expected, known = pagemeta.render_game_page(self.template, self.games, "old-game")
        self.assertTrue(known)
        for path in ("/game.html?g=old-game", "/game?g=old-game"):
            status, h, body = self.raw("GET", path)
            self.assertEqual(status, 200, path)
            self.assertEqual(body.decode("utf-8"), expected, path)
            self.assertEqual(h["content-type"], "text/html; charset=utf-8")
            self.assertEqual(h["cache-control"], "no-store")
            self.assertNotIn("x-robots-tag", h)
        status, h, body = self.raw("HEAD", "/game.html?g=old-game")
        self.assertEqual((status, body), (200, b""))

    def test_unknown_game_and_admin_host_are_noindex(self):
        for path in ("/game.html?g=nope", "/game.html", "/game?g="):
            status, h, body = self.raw("GET", path)
            self.assertEqual(status, 200)
            self.assertEqual(body.decode("utf-8"), self.template, path)
            self.assertEqual(h["x-robots-tag"], "noindex", path)
        status, h, body = self.raw("GET", "/game.html?g=old-game", headers={"Host": f"admin.localhost:{self.port}"})
        self.assertEqual(h["x-robots-tag"], "noindex")
        self.assertIn(b"<title>Old Game by Tester", body)

    def test_cards_and_sitemap_are_made_on_request(self):
        status, h, body = self.raw("GET", "/cards/old-game.png")
        self.assertEqual((status, h["content-type"]), (200, "image/png"))
        self.assertEqual(body, cards.game_card(make_png(), "old-game"))
        for path in ("/cards/nope.png", "/cards/Old-Game.png", "/cards/old-game.PNG"):
            self.assertEqual(self.raw("GET", path)[0], 404, path)
        status, h, body = self.raw("GET", "/sitemap.xml")
        self.assertEqual((status, h["content-type"]), (200, "application/xml"))
        self.assertEqual(body.decode("utf-8"), pagemeta.sitemap_xml(self.games))
        status, _, body = self.raw("GET", "/robots.txt")
        self.assertEqual(status, 200)
        self.assertIn(b"Sitemap: https://playbrewretro.com/sitemap.xml", body)

    def test_a_site_without_game_html_is_a_plain_404(self):
        os.remove(os.path.join(self.site, "game.html"))
        self.assertEqual(self.raw("GET", "/game.html?g=old-game")[0], 404)


if __name__ == "__main__":
    unittest.main()
