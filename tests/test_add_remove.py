"""add_game.py, remove_game.py and the text-preserving catalog edits behind them."""

import hashlib
import json
import os
import shutil
import unittest
from unittest import mock

from helpers import (
    REAL_SITE, TempDirTestCase, make_entry, make_png, make_rom, read_bytes, run_cli, write_site,
)

import add_game
import catalog
import remove_game
import validate
from pngutil import png_size


class AddRemoveTests(TempDirTestCase):
    def setUp(self):
        super().setUp()
        self.site = self.path("site")
        old = make_rom(seed=9)
        write_site(self.site, [(make_entry("old-game", old), old, make_png())])
        # Use the seeded catalog's hand formatting so round-trips are tested on real-looking text.
        shutil.copyfile(os.path.join(REAL_SITE, "games.json"), self.path("real-games.json"))
        self.catalog = os.path.join(self.site, "games.json")
        self.rom = make_rom(seed=42, size=64 * 1024, cgb=0x80)
        self.rom_path = self.write("in/Star Hopper.gbc", self.rom)

    def add(self, *extra, rom=None):
        argv = [rom or self.rom_path, "--title", "Star Hopper!", "--description", "Hop about.",
                "--creator", "Ada", "--tags", "arcade, platformer", "--site-dir", self.site,
                "--added-at", "2026-11-13", *extra]
        return run_cli(add_game.main, argv)

    def test_slugify(self):
        self.assertEqual(add_game.slugify("Star Hopper: Deluxe!"), "star-hopper-deluxe")
        self.assertEqual(add_game.slugify("Café Ünïcode"), "cafe-unicode")
        long = add_game.slugify("word " * 20)
        self.assertLessEqual(len(long), 48)
        self.assertFalse(long.endswith("-"))
        self.assertEqual(add_game.slugify("!!!"), "")

    def test_happy_path(self):
        before = read_bytes(self.catalog)
        code, out, err = self.add("--creator-url", "https://example.com/ada", "--license", "MIT",
                                  "--source-url", "https://example.com/src", "--concept", "Hop.", "--verified",
                                  "--controls", "D-pad moves, A hops.")
        self.assertEqual(code, 0, err)
        d = os.path.join(self.site, "games", "star-hopper")
        self.assertEqual(read_bytes(os.path.join(d, "star-hopper.gbc")), self.rom)
        self.assertEqual(png_size(read_bytes(os.path.join(d, "cover.png"))), (160, 144))
        text = read_bytes(self.catalog).decode("utf-8")
        self.assertTrue(text.endswith("}\n"))
        data = json.loads(text)
        first = data["games"][0]
        self.assertEqual(list(first), ["slug", "title", "description", "controls", "creator", "tags", "addedAt",
                                       "rom", "cover", "sourceUrl", "license", "verifiedOnChromatic", "concept"])
        self.assertEqual(first["controls"], "D-pad moves, A hops.")
        self.assertEqual(first["slug"], "star-hopper")
        self.assertEqual(first["title"], "Star Hopper!")
        self.assertEqual(first["tags"], ["arcade", "platformer"])
        self.assertEqual(first["rom"], {"path": "games/star-hopper/star-hopper.gbc", "sizeBytes": 65536,
                                        "sha256": hashlib.sha256(self.rom).hexdigest(), "cgb": "enhanced"})
        self.assertTrue(first["verifiedOnChromatic"])
        self.assertEqual(data["games"][1:], json.loads(before)["games"])
        self.assertIn('\n  "games": [\n    {\n      "slug": "star-hopper"', text)
        r = validate.validate_catalog(self.site)
        self.assertTrue(r["ok"], validate.format_report(r))

    def test_custom_cover_and_slug(self):
        cover = self.write("in/cover.png", make_png(colour=(1, 2, 3)))
        code, _, err = self.add("--cover", cover, "--slug", "hopper")
        self.assertEqual(code, 0, err)
        self.assertEqual(read_bytes(os.path.join(self.site, "games", "hopper", "cover.png")), read_bytes(cover))

    def test_dry_run_writes_nothing(self):
        before = read_bytes(self.catalog)
        code, out, _ = self.add("--dry-run")
        self.assertEqual(code, 0)
        self.assertIn('"slug": "star-hopper"', out)
        self.assertEqual(read_bytes(self.catalog), before)
        self.assertFalse(os.path.exists(os.path.join(self.site, "games", "star-hopper")))

    def test_refuses_duplicates(self):
        self.assertEqual(self.add()[0], 0)
        after_first = read_bytes(self.catalog)
        code, _, err = self.add()  # same slug and same ROM
        self.assertEqual(code, 1)
        self.assertIn("already in the catalog", err)
        code, _, err = self.add("--slug", "other-name")  # same ROM, new slug
        self.assertEqual(code, 1)
        self.assertIn("this ROM is already in the catalog as 'star-hopper'", err)
        self.assertEqual(read_bytes(self.catalog), after_first)
        self.assertFalse(os.path.exists(os.path.join(self.site, "games", "other-name")))

    def test_refuses_bad_input(self):
        before = read_bytes(self.catalog)
        bad_rom = self.write("in/bad.gbc", make_rom(seed=5, cgb=0x00))
        cases = [
            (self.add(rom=bad_rom), "CGB flag"),
            (self.add(rom=self.write("in/x.gb", make_rom(seed=6))), "must end in .gbc"),
            (self.add("--tags", "fps"), "unknown tag"),
            (self.add("--tags", "arcade,rpg,puzzle,racing"), "1-3 tags"),
            (self.add("--slug", "Bad Slug"), "slug"),
            (self.add("--slug", "../escape"), "slug"),
            (self.add("--creator-url", "javascript:x"), "creator.url"),
            (self.add("--added-at", "2026-02-30"), "addedAt"),
            (self.add("--cover", self.write("in/big.png", make_png(320, 288))), "160x144"),
            (self.add("--license", "x" * 41), "license"),
        ]
        for (code, _, err), needle in cases:
            self.assertEqual(code, 1, needle)
            self.assertIn(needle, err)
        self.assertEqual(read_bytes(self.catalog), before)
        self.assertEqual(sorted(os.listdir(os.path.join(self.site, "games"))), ["old-game"])

    def test_atomic_write_failure_leaves_catalog_and_cleans_up(self):
        before = read_bytes(self.catalog)
        with mock.patch("catalog.os.replace", side_effect=OSError("disk full")):
            code, _, err = self.add()
        self.assertEqual(code, 1)
        self.assertIn("disk full", err)
        self.assertEqual(read_bytes(self.catalog), before)
        self.assertFalse(os.path.exists(os.path.join(self.site, "games", "star-hopper")))
        self.assertEqual([n for n in os.listdir(self.site) if n.startswith(".tmp-")], [])

    def test_atomic_write_uses_replace(self):
        calls = []
        real = os.replace

        def spy(src, dst):
            calls.append((src, dst))
            return real(src, dst)

        with mock.patch("catalog.os.replace", side_effect=spy):
            self.assertEqual(self.add()[0], 0)
        self.assertEqual(len(calls), 1)
        src, dst = calls[0]
        self.assertEqual(os.path.dirname(src), os.path.dirname(dst))
        self.assertEqual(os.path.abspath(dst), os.path.abspath(self.catalog))

    def test_add_then_remove_round_trips_seeded_catalog(self):
        shutil.copyfile(self.path("real-games.json"), self.catalog)
        before = read_bytes(self.catalog)
        self.assertEqual(self.add()[0], 0)
        self.assertNotEqual(read_bytes(self.catalog), before)
        code, _, err = run_cli(remove_game.main, ["star-hopper", "--yes", "--site-dir", self.site])
        self.assertEqual(code, 0, err)
        self.assertEqual(read_bytes(self.catalog), before)
        self.assertFalse(os.path.exists(os.path.join(self.site, "games", "star-hopper")))

    def test_remove_dry_run_and_confirmation(self):
        before = read_bytes(self.catalog)
        code, out, _ = run_cli(remove_game.main, ["old-game", "--dry-run", "--site-dir", self.site])
        self.assertEqual(code, 0)
        self.assertIn("site/games/old-game/old-game.gbc", out)
        with mock.patch("sys.stdin.isatty", return_value=False):
            code, _, err = run_cli(remove_game.main, ["old-game", "--site-dir", self.site])
        self.assertEqual(code, 1)
        self.assertIn("--yes", err)
        self.assertEqual(read_bytes(self.catalog), before)
        self.assertTrue(os.path.isdir(os.path.join(self.site, "games", "old-game")))

    def test_remove_prints_the_ban_command_for_its_rom(self):
        sha = json.loads(read_bytes(self.catalog))["games"][0]["rom"]["sha256"]
        code, out, err = run_cli(remove_game.main, ["old-game", "--yes", "--site-dir", self.site])
        self.assertEqual(code, 0, err)
        self.assertIn(f"python3 tools/review.py ban {sha} --reason 'Removed old-game from the library'", out)
        code, out, _ = run_cli(remove_game.main, ["old-game", "--dry-run", "--site-dir", self.site])
        self.assertNotIn("review.py ban", out)

    def test_remove_unknown_and_invalid_slug(self):
        self.assertEqual(run_cli(remove_game.main, ["nope", "--yes", "--site-dir", self.site])[0], 1)
        self.assertEqual(run_cli(remove_game.main, ["../games", "--yes", "--site-dir", self.site])[0], 1)
        self.assertTrue(os.path.isdir(os.path.join(self.site, "games")))

    def test_remove_last_middle_and_only(self):
        # add three games, then remove in an order that hits middle, last and only-entry cases
        for i, slug in enumerate(("b-two", "c-three")):
            rom = self.write(f"in/{slug}.gbc", make_rom(seed=100 + i))
            self.assertEqual(self.add("--slug", slug, rom=rom)[0], 0)
        games = lambda: [g["slug"] for g in json.loads(read_bytes(self.catalog))["games"]]  # noqa: E731
        self.assertEqual(games(), ["c-three", "b-two", "old-game"])
        for slug, left in (("b-two", ["c-three", "old-game"]), ("old-game", ["c-three"]), ("c-three", [])):
            code, _, err = run_cli(remove_game.main, [slug, "--yes", "--site-dir", self.site])
            self.assertEqual(code, 0, err)
            self.assertEqual(games(), left)
        self.assertEqual(json.loads(read_bytes(self.catalog)), {"version": 1, "games": []})
        # adding to an empty array works too
        self.assertEqual(self.add()[0], 0)
        self.assertEqual(games(), ["star-hopper"])
        self.assertTrue(validate.validate_catalog(self.site)["ok"])


class CatalogTextTests(unittest.TestCase):
    def test_strings_with_brackets_do_not_confuse_the_scanner(self):
        text = '{"note": "has ] and } and \\" inside", "version": 1, "games": [\n  {"slug": "a", "x": "]}"}\n]}\n'
        new = catalog.insert_first_entry(text, {"slug": "b"})
        self.assertEqual([g["slug"] for g in json.loads(new)["games"]], ["b", "a"])
        self.assertEqual(catalog.remove_entry(new, 0), text)


if __name__ == "__main__":
    unittest.main()
