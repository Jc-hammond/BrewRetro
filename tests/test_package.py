"""package.py: what goes into the deploy zip, and what is refused; and the Cloudflare files
(site/_routes.json, site/_headers) that ship with it."""

import json
import os
import re
import shutil
import unittest
import zipfile

from helpers import REAL_SITE, ROOT, TempDirTestCase, make_entry, make_png, make_rom, read_bytes, run_cli, write_site

import files
import cards
import package
import pagemeta
import validate
from pngutil import decode_png, png_size


class PackageTests(TempDirTestCase):
    def setUp(self):
        super().setUp()
        self.site = self.path("site")
        rom = make_rom(seed=3000)
        write_site(self.site, [(make_entry("one-game", rom), rom, make_png())])
        self.write("site/index.html", b"<!doctype html>")
        self.write("site/_worker.js", b"export default {};")
        self.write("site/assets/js/app.js", b"//")
        self.write("site/.DS_Store", b"junk")
        self.write("site/assets/.DS_Store", b"junk")
        self.write("site/assets/__pycache__/x.pyc", b"junk")
        self.out = self.path("out", "site.zip")
        os.makedirs(self.path("out"))

    def pack(self):
        return run_cli(package.main, ["--site-dir", self.site, "--output", self.out])

    def test_layout(self):
        code, out, err = self.pack()
        self.assertEqual(code, 0, err)
        with zipfile.ZipFile(self.out) as z:
            names = z.namelist()
            self.assertEqual(names, sorted(names))
            self.assertEqual(names, ["_worker.js", "assets/js/app.js", "cards/one-game.png", "games.json",
                                     "games/one-game/cover.png", "games/one-game/one-game.gbc", "index.html",
                                     "sitemap.xml"])
            self.assertEqual(z.read("_worker.js"), b"export default {};")
            self.assertEqual(z.read("games.json"), read_bytes(os.path.join(self.site, "games.json")))
        self.assertIn("8 files", out)
        self.assertIn("KB", out)
        self.assertIn("_worker.js", out)

    def test_deterministic(self):
        self.assertEqual(self.pack()[0], 0)
        first = read_bytes(self.out)
        os.utime(os.path.join(self.site, "index.html"), (1, 1))
        self.assertEqual(self.pack()[0], 0)
        self.assertEqual(read_bytes(self.out), first)

    def test_without_worker(self):
        os.remove(os.path.join(self.site, "_worker.js"))
        code, out, err = self.pack()
        self.assertEqual(code, 0, err)
        with zipfile.ZipFile(self.out) as z:
            self.assertNotIn("_worker.js", z.namelist())

    def test_refuses_secrets_and_pending(self):
        for rel in ("_pending/abcdef-01234567/rom.gbc", ".local/abcdef-01234567/record.json",
                    ".local/stats.sqlite3", ".env", ".env.local", "assets/.env.production",
                    "record.json", "games/one-game/record.json", "stats.sqlite3", "stats.sqlite3-journal",
                    "assets/data.db", "x.SQLITE", "stats.sqlite3-wal"):
            with self.subTest(rel=rel):
                p = self.write("site/" + rel, b"secret")
                code, _, err = self.pack()
                self.assertEqual(code, 1)
                self.assertIn("Refusing to package", err)
                self.assertFalse(os.path.exists(self.out))
                os.remove(p)
                if "/" in rel and rel.split("/")[0] in ("_pending", ".local"):
                    shutil.rmtree(os.path.join(self.site, rel.split("/")[0]))
        self.assertEqual(self.pack()[0], 0)

    def build(self, out_dir):
        return run_cli(package.main, ["--site-dir", self.site, "--dir", out_dir])

    def listing(self, root):
        found = []
        for dirpath, _, names in os.walk(root):
            for n in names:
                found.append(os.path.relpath(os.path.join(dirpath, n), root).replace(os.sep, "/"))
        return sorted(found)

    def test_dir_build_holds_the_same_files_as_the_zip(self):
        self.write("site/assets/js/dev/upload-stub.js", b"// test helper")
        dist = self.path("dist")
        code, out, err = self.build(dist)
        self.assertEqual(code, 0, err)
        self.assertEqual(self.pack()[0], 0)
        with zipfile.ZipFile(self.out) as z:
            self.assertEqual(self.listing(dist), sorted(z.namelist()))
        self.assertIn("_worker.js", os.listdir(dist))
        self.assertEqual(read_bytes(os.path.join(dist, "_worker.js")), b"export default {};")
        self.assertIn(dist, out)

    def test_dir_build_refuses_a_folder_with_files_in_it_and_the_site_itself(self):
        dist = self.path("dist")
        os.makedirs(dist)
        self.assertEqual(self.build(dist)[0], 0)          # an empty folder is fine
        code, _, err = self.build(dist)                    # now it has a build in it
        self.assertEqual(code, 1)
        self.assertIn("remove it first", err)
        code, _, err = self.build(os.path.join(self.site, "dist"))
        self.assertEqual(code, 1)
        self.assertIn("outside the site folder", err)

    def test_dir_build_refuses_when_validation_fails(self):
        os.remove(os.path.join(self.site, "games.json"))
        dist = self.path("dist")
        self.assertEqual(self.build(dist)[0], 1)
        self.assertFalse(os.path.exists(dist))

    def test_cloudflare_files_and_the_admin_page_ship_at_the_root(self):
        self.write("site/_routes.json", b'{"version": 1, "include": ["/api/*"], "exclude": []}')
        self.write("site/_headers", b"/games/*\n  Cache-Control: public, max-age=86400\n")
        self.write("site/admin/index.html", b"<!doctype html>")
        self.write("site/admin/admin.js", b"//")
        self.assertTrue(validate.validate_catalog(self.site)["ok"], "validate.py ignores them")
        dist = self.path("dist")
        self.assertEqual(self.build(dist)[0], 0)
        self.assertEqual(self.pack()[0], 0)
        with zipfile.ZipFile(self.out) as z:
            names = z.namelist()
        for name in ("_worker.js", "_routes.json", "_headers", "admin/index.html", "admin/admin.js"):
            self.assertIn(name, names)
            self.assertTrue(os.path.isfile(os.path.join(dist, name)), name)
        self.assertEqual(read_bytes(os.path.join(dist, "_headers")), read_bytes(os.path.join(self.site, "_headers")))

    def test_each_game_gets_a_card_and_a_sitemap_line(self):
        rom = make_rom(seed=3002)
        write_site(self.site, [(make_entry("one-game", make_rom(seed=3000), addedAt="2026-11-02"), make_rom(seed=3000),
                                make_png(colour=(200, 30, 30))),
                               (make_entry("two-game", rom, addedAt="2026-11-05"), rom, make_png(colour=(20, 160, 60)))])
        dist = self.path("dist")
        self.assertEqual(self.build(dist)[0], 0)
        self.assertEqual(sorted(os.listdir(os.path.join(dist, "cards"))), ["one-game.png", "two-game.png"])
        for slug, colour in (("one-game", (200, 30, 30)), ("two-game", (20, 160, 60))):
            data = read_bytes(os.path.join(dist, "cards", f"{slug}.png"))
            self.assertEqual(png_size(data), (cards.CARD_WIDTH, cards.CARD_HEIGHT))
            self.assertEqual(data, cards.game_card(make_png(colour=colour), slug))
            width, _, px = decode_png(data)
            at = (300 * width + 300) * 4  # inside the label, where the cover is drawn 3x
            self.assertEqual(tuple(px[at:at + 3]), colour)
        sitemap = read_bytes(os.path.join(dist, "sitemap.xml")).decode("utf-8")
        self.assertIn("<loc>https://playbrewretro.com/game.html?g=two-game</loc><lastmod>2026-11-05</lastmod>", sitemap)
        self.assertIn("<loc>https://playbrewretro.com/</loc><lastmod>2026-11-05</lastmod>", sitemap)
        self.assertEqual(sitemap, pagemeta.sitemap_xml(json.loads(read_bytes(os.path.join(self.site, "games.json")))["games"]))

    def test_refuses_files_that_the_build_makes(self):
        for rel in ("sitemap.xml", "cards/one-game.png", "cards/other.png"):
            with self.subTest(rel=rel):
                p = self.write("site/" + rel, b"stale")
                code, _, err = self.pack()
                self.assertEqual(code, 1)
                self.assertIn("made at build time", err)
                self.assertFalse(os.path.exists(self.out))
                os.remove(p)
        self.assertEqual(self.pack()[0], 0)

    def test_dev_folders_are_left_out(self):
        self.write("site/assets/js/dev/upload-stub.js", b"// test helper")
        self.write("site/dev/notes.txt", b"local only")
        code, _, err = self.pack()
        self.assertEqual(code, 0, err)
        with zipfile.ZipFile(self.out) as z:
            self.assertFalse([n for n in z.namelist() if "dev/" in n])

    def test_a_game_called_dev_is_kept(self):
        rom = make_rom(seed=3001)
        write_site(self.site, [(make_entry("one-game", make_rom(seed=3000)), make_rom(seed=3000), make_png()),
                               (make_entry("dev", rom), rom, make_png())])
        code, _, err = self.pack()
        self.assertEqual(code, 0, err)
        with zipfile.ZipFile(self.out) as z:
            self.assertIn("games/dev/dev.gbc", z.namelist())

    def test_refuses_when_validation_fails(self):
        with open(os.path.join(self.site, "games.json"), "w") as f:
            f.write('{"version": 1, "games": [{"slug": "BAD"}]}')
        code, _, err = self.pack()
        self.assertEqual(code, 1)
        self.assertIn("Validation failed", err)
        self.assertFalse(os.path.exists(self.out))

    def test_refuses_symlink_out_of_site_and_zip_inside_site(self):
        self.write("outside.txt", b"private")
        os.symlink(self.path("outside.txt"), os.path.join(self.site, "leak.txt"))
        code, _, err = self.pack()
        self.assertEqual(code, 1)
        self.assertIn("outside the site folder", err)
        os.remove(os.path.join(self.site, "leak.txt"))
        code, _, err = run_cli(package.main, ["--site-dir", self.site, "--output",
                                              os.path.join(self.site, "x.zip")])
        self.assertEqual(code, 1)
        self.assertIn("outside the site folder", err)

    def test_replaces_existing_zip_atomically(self):
        with open(self.out, "wb") as f:
            f.write(b"old")
        self.assertEqual(self.pack()[0], 0)
        self.assertTrue(zipfile.is_zipfile(self.out))
        self.assertEqual([n for n in os.listdir(self.path("out")) if n.startswith(".tmp-")], [])


def pages_rule_matches(rule: str, path: str) -> bool:
    """Cloudflare Pages _routes.json matching: `*` stands for anything, including slashes."""
    return re.fullmatch(".*".join(re.escape(part) for part in rule.split("*")), path) is not None


class RoutesFileTests(unittest.TestCase):
    """site/_routes.json decides which requests run the worker (each counts against the daily limit)."""

    def setUp(self):
        with open(os.path.join(REAL_SITE, "_routes.json"), encoding="utf-8") as f:
            self.routes = json.load(f)
        with open(os.path.join(REAL_SITE, "_worker.js"), encoding="utf-8") as f:
            self.worker = f.read()

    def covered(self, path: str) -> bool:
        return any(pages_rule_matches(r, path) for r in self.routes["include"]) and \
            not any(pages_rule_matches(r, path) for r in self.routes["exclude"])

    def test_shape_and_cloudflare_limits(self):
        self.assertEqual(set(self.routes), {"version", "include", "exclude"})
        self.assertEqual(self.routes["version"], 1)
        rules = self.routes["include"] + self.routes["exclude"]
        self.assertIn("/api/*", self.routes["include"])
        self.assertLessEqual(len(rules), 100)
        self.assertGreaterEqual(len(self.routes["include"]), 1)
        for rule in rules:
            self.assertIsInstance(rule, str)
            self.assertTrue(rule.startswith("/"), rule)
            self.assertLessEqual(len(rule), 100, rule)
        self.assertEqual(len(rules), len(set(rules)), "no repeats")

    def test_every_worker_route_runs_the_worker(self):
        literals = set(re.findall(r"'(/api/[a-z/]*)'", self.worker))
        self.assertTrue({"/api/submissions", "/api/reports", "/api/feedback", "/api/stats", "/api/plays",
                         "/api/likes", "/api/admin/"} <= literals, literals)
        block = re.search(r"const ADMIN_ROUTES = \{(.*?)\};", self.worker, re.S).group(1)
        names = re.findall(r"^\s*([a-z]+):", block, re.M)
        self.assertEqual(sorted(names), ["bans", "feedback", "games", "overview", "reports", "session", "submissions"])
        paths = literals | {f"/api/admin/{n}" for n in names} | {
            "/api/admin/submissions/abcdef-12345678/publish", "/api/admin/games/star-hopper", "/api/nope",
            "/admin", "/admin/", "/admin/index.html", "/admin/admin.js", "/_worker.js", "/_worker.js/x",
            "/game.html", "/game"}
        for path in paths:
            self.assertTrue(self.covered(path), path)

    def test_static_files_do_not_run_the_worker(self):
        for path in ("/", "/index.html", "/about.html", "/about", "/games.json", "/games/meteor-mayhem/meteor-mayhem.gbc",
                     "/play/index.html", "/play/", "/vendor/binjgb/binjgb.wasm", "/assets/css/site.css", "/apix",
                     "/administrator", "/games", "/game/", "/game.htm", "/sitemap.xml", "/robots.txt",
                     "/cards/meteor-mayhem.png", "/assets/img/card.png"):
            self.assertFalse(self.covered(path), path)

    def test_the_worker_answers_the_game_page_paths_it_is_sent(self):
        block = re.search(r"const GAME_PAGE_PATHS = new Set\(\[(.*?)\]\);", self.worker).group(1)
        self.assertEqual(sorted(re.findall(r"'([^']+)'", block)), ["/game", "/game.html"])
        self.assertEqual(sorted(pagemeta.GAME_PAGE_PATHS), ["/game", "/game.html"])
        for path in pagemeta.GAME_PAGE_PATHS:
            self.assertTrue(self.covered(path), path)

    def test_headers_file_caches_roms_covers_and_the_emulator_for_a_day(self):
        with open(os.path.join(REAL_SITE, "_headers"), encoding="utf-8") as f:
            lines = [line.rstrip("\n") for line in f if line.strip() and not line.startswith("#")]
        rules = {}
        for line in lines:
            if not line.startswith(" "):
                current = line
                rules[current] = []
            else:
                rules[current].append(line.strip())
        self.assertEqual(rules, {"/games/*": ["Cache-Control: public, max-age=86400"],
                                 "/cards/*": ["Cache-Control: public, max-age=86400"],
                                 "/vendor/*": ["Cache-Control: public, max-age=86400"],
                                 "https://admin.playbrewretro.com/*": ["X-Robots-Tag: noindex"]})
        self.assertFalse(pages_rule_matches("/games/*", "/games.json"), "the catalog keeps the defaults")


class GitignoreTests(TempDirTestCase):
    def test_generated_files_are_ignored(self):
        with open(os.path.join(ROOT, ".gitignore"), encoding="utf-8") as f:
            patterns = {line.strip() for line in f if line.strip() and not line.startswith("#")}
        for p in ("_backups/", "_incoming/", ".local/", "brew-retro-site.zip", "__pycache__/", ".DS_Store",
                  "*.sqlite3"):
            self.assertIn(p, patterns)
        self.assertEqual(os.path.relpath(files.DEFAULT_PENDING_DIR, ROOT), ".local")
