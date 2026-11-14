"""Checks against the real site/ folder. These only read it; edits happen on a temp copy."""

import os
import shutil
import unittest

from helpers import REAL_SITE, TempDirTestCase, make_rom, read_bytes, run_cli

import add_game
import remove_game
import validate


class RealSiteTests(TempDirTestCase):
    def test_real_catalog_validates(self):
        report = validate.validate_catalog(REAL_SITE)
        self.assertTrue(report["ok"], validate.format_report(report))

    def test_add_and_remove_on_a_copy_round_trips(self):
        site = self.path("site")
        shutil.copytree(REAL_SITE, site, ignore=shutil.ignore_patterns("vendor", "play", "assets"))
        before = read_bytes(os.path.join(site, "games.json"))
        rom = self.write("new.gbc", make_rom(seed=77))
        code, _, err = run_cli(add_game.main, [rom, "--title", "Round Trip", "--description", "Test.",
                                               "--creator", "Tester", "--tags", "other", "--site-dir", site])
        self.assertEqual(code, 0, err)
        self.assertTrue(validate.validate_catalog(site)["ok"])
        code, _, err = run_cli(remove_game.main, ["round-trip", "--yes", "--site-dir", site])
        self.assertEqual(code, 0, err)
        self.assertEqual(read_bytes(os.path.join(site, "games.json")), before)


if __name__ == "__main__":
    unittest.main()
