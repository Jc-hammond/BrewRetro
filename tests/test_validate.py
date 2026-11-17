"""validate.py: the catalog rules, field by field and file by file."""

import copy
import hashlib
import json
import os
import unittest

from helpers import (
    TempDirTestCase, make_entry, make_png, make_rom, run_cli, write_catalog, write_site,
)

import validate


class CatalogValidationTests(TempDirTestCase):
    def setUp(self):
        super().setUp()
        self.site = self.path("site")
        self.rom_a = make_rom(seed=1)
        self.rom_b = make_rom(seed=2, cgb=0x80, size=64 * 1024)
        self.a = make_entry("alpha", self.rom_a)
        self.b = make_entry("beta-two", self.rom_b, tags=["puzzle", "rpg"])
        write_site(self.site, [(self.a, self.rom_a, make_png()), (self.b, self.rom_b, make_png())])

    # helpers -------------------------------------------------------------------------
    def report(self):
        return validate.validate_catalog(self.site)

    def errors_after(self, change, which=0):
        """Apply `change(entry)` to a copy of one entry, rewrite the catalog, return its errors."""
        entries = [copy.deepcopy(self.a), copy.deepcopy(self.b)]
        change(entries[which])
        write_catalog(self.site, entries)
        r = self.report()
        self.assertFalse(r["ok"])
        return r["games"][which]["errors"]

    def assertErrorAfter(self, change, needle, which=0):
        errs = self.errors_after(change, which)
        self.assertTrue(any(needle in e for e in errs), f"{needle!r} not in {errs}")

    # baseline ------------------------------------------------------------------------
    def test_fixture_is_valid(self):
        r = self.report()
        self.assertTrue(r["ok"], validate.format_report(r))
        self.assertEqual(r["catalog"]["warnings"], [])

    def test_controls_is_one_line_of_up_to_160_characters(self):
        self.a["controls"] = "D-pad moves, A jumps." + "x" * 139
        write_catalog(self.site, [self.a, self.b])
        r = self.report()
        self.assertTrue(r["ok"], validate.format_report(r))
        self.assertEqual(r["games"][0]["warnings"], [], "a known field")
        self.assertErrorAfter(lambda e: e.update(controls="x" * 161), "controls must be 1-160 characters")
        self.assertErrorAfter(lambda e: e.update(controls=""), "controls must be 1-160 characters")
        self.assertErrorAfter(lambda e: e.update(controls="Two\nlines"), "controls must be one line")
        self.assertErrorAfter(lambda e: e.update(controls=["A"]), "controls must be a string")

    def test_updated_at_is_a_real_date_not_before_added_at(self):
        self.a["updatedAt"] = self.a["addedAt"]
        self.b["updatedAt"] = "2027-01-31"
        write_catalog(self.site, [self.a, self.b])
        r = self.report()
        self.assertTrue(r["ok"], validate.format_report(r))
        self.assertEqual(r["games"][1]["warnings"], [], "a known field")
        self.assertErrorAfter(lambda e: e.update(updatedAt="2026-10-31"), "must not be earlier than addedAt")
        self.assertErrorAfter(lambda e: e.update(updatedAt="2026-02-30"), "updatedAt must be a real date")
        self.assertErrorAfter(lambda e: e.update(updatedAt=20261116), "updatedAt must be a real date")

    def test_cli_and_json_output(self):
        code, out, _ = run_cli(validate.main, ["--site-dir", self.site])
        self.assertEqual(code, 0)
        self.assertIn("PASSED: 2 games", out)
        code, out, _ = run_cli(validate.main, ["--site-dir", self.site, "--json"])
        self.assertEqual(code, 0)
        self.assertTrue(json.loads(out)["ok"])
        self.errors_after(lambda e: e.update(title=""))
        code, out, _ = run_cli(validate.main, ["--site-dir", self.site])
        self.assertEqual(code, 1)
        self.assertIn("FAIL alpha", out)

    # catalog shape -------------------------------------------------------------------
    def test_missing_and_invalid_json(self):
        os.remove(os.path.join(self.site, "games.json"))
        self.assertFalse(self.report()["ok"])
        with open(os.path.join(self.site, "games.json"), "w") as f:
            f.write("{not json")
        r = self.report()
        self.assertFalse(r["ok"])
        self.assertIn("not valid JSON", r["catalog"]["errors"][0])

    def test_shape(self):
        for doc, needle in (
            ([], "top level"),
            ({"version": 2, "games": []}, "version"),
            ({"version": 1, "games": {}}, '"games" must be an array'),
        ):
            with open(os.path.join(self.site, "games.json"), "w") as f:
                json.dump(doc, f)
            r = self.report()
            self.assertFalse(r["ok"])
            self.assertTrue(any(needle in e for e in r["catalog"]["errors"]), r)

    def test_entry_not_object(self):
        write_catalog(self.site, ["nope"])
        r = self.report()
        self.assertFalse(r["ok"])
        self.assertIn("entry must be a JSON object", r["games"][0]["errors"])

    def test_missing_required_field(self):
        for key in validate.REQUIRED_KEYS:
            if key == "slug":
                continue
            self.assertErrorAfter(lambda e, k=key: e.pop(k), f"missing required field {key!r}")
        self.assertErrorAfter(lambda e: e["rom"].pop("sha256"), "missing required field 'rom.sha256'")

    def test_unknown_fields_are_warnings(self):
        entries = [dict(self.a, extra=1), self.b]
        write_catalog(self.site, entries)
        r = self.report()
        self.assertTrue(r["ok"])
        self.assertTrue(any("unknown field 'extra'" in w for w in r["games"][0]["warnings"]))

    # field rules ---------------------------------------------------------------------
    def test_slug_rules(self):
        for bad in ("Alpha", "al_pha", "-alpha", "alpha-", "al--pha", "", "a" * 49, 7):
            self.assertErrorAfter(lambda e, s=bad: e.update(slug=s), "slug")

    def test_duplicate_slug(self):
        self.assertErrorAfter(lambda e: e.update(slug="alpha"), "duplicate slug", which=1)

    def test_text_lengths(self):
        self.assertErrorAfter(lambda e: e.update(title=""), "title must be 1-60")
        self.assertErrorAfter(lambda e: e.update(title="x" * 61), "title must be 1-60")
        self.assertErrorAfter(lambda e: e.update(title=5), "title must be a string")
        self.assertErrorAfter(lambda e: e.update(description="x" * 281), "description must be 1-280")
        self.assertErrorAfter(lambda e: e.update(license="x" * 41), "license must be 1-40")
        self.assertErrorAfter(lambda e: e.update(concept="x" * 601), "concept must be 1-600")
        self.assertErrorAfter(lambda e: e.update(title="   "), "must not be blank")

    def test_creator(self):
        self.assertErrorAfter(lambda e: e.update(creator="Bob"), "creator must be an object")
        self.assertErrorAfter(lambda e: e.update(creator={"name": ""}), "creator.name")
        self.assertErrorAfter(lambda e: e.update(creator={"name": "A", "url": "ftp://x.org"}), "creator.url")

    def test_urls_http_only(self):
        for bad in ("javascript:alert(1)", "ftp://x.org/", "example.com", "https://", "http://a b.com"):
            self.assertErrorAfter(lambda e, u=bad: e.update(sourceUrl=u), "sourceUrl must be an http(s) URL")
        entries = [dict(self.a, sourceUrl="http://example.com/x"), self.b]
        write_catalog(self.site, entries)
        self.assertTrue(self.report()["ok"])

    def test_tags(self):
        self.assertErrorAfter(lambda e: e.update(tags=[]), "tags must be a list of 1-3")
        self.assertErrorAfter(lambda e: e.update(tags=["arcade", "rpg", "puzzle", "racing"]), "1-3")
        self.assertErrorAfter(lambda e: e.update(tags="arcade"), "1-3")
        self.assertErrorAfter(lambda e: e.update(tags=["fps"]), "unknown tag 'fps'")
        self.assertErrorAfter(lambda e: e.update(tags=["arcade", "arcade"]), "must not repeat")

    def test_date(self):
        for bad in ("2026-13-01", "2026-02-30", "26-11-01", "2026/11/01", 20261101):
            self.assertErrorAfter(lambda e, d=bad: e.update(addedAt=d), "addedAt")

    def test_sha256_format(self):
        self.assertErrorAfter(lambda e: e["rom"].update(sha256=e["rom"]["sha256"].upper()), "64 lowercase hex")
        self.assertErrorAfter(lambda e: e["rom"].update(sha256="abc"), "64 lowercase hex")

    def test_size_and_cgb_types(self):
        self.assertErrorAfter(lambda e: e["rom"].update(sizeBytes="32768"), "positive integer")
        self.assertErrorAfter(lambda e: e["rom"].update(sizeBytes=True), "positive integer")
        self.assertErrorAfter(lambda e: e["rom"].update(cgb="yes"), "rom.cgb must be")
        self.assertErrorAfter(lambda e: e.update(verifiedOnChromatic="no"), "verifiedOnChromatic")

    # paths and files -----------------------------------------------------------------
    def test_paths_must_be_relative_and_inside_site(self):
        for bad in ("/games/alpha/alpha.gbc", "../alpha.gbc", "games/../../x.gbc", "games\\alpha.gbc",
                    "https://x.org/a.gbc", "games//alpha.gbc", "./games/alpha/alpha.gbc"):
            self.assertErrorAfter(lambda e, p=bad: e["rom"].update(path=p), "rom.path")
        self.assertErrorAfter(lambda e: e.update(cover="/abs/cover.png"), "cover must be a relative path")
        self.assertErrorAfter(lambda e: e.update(cover="../cover.png"), "cover must not contain")

    def test_symlink_escape(self):
        outside = self.write("outside.png", make_png())
        link = os.path.join(self.site, "games", "alpha", "link.png")
        os.symlink(outside, link)
        self.assertErrorAfter(lambda e: e.update(cover="games/alpha/link.png"), "resolves outside site/")

    def test_rom_path_layout(self):
        os.makedirs(os.path.join(self.site, "roms"))
        with open(os.path.join(self.site, "roms", "alpha.gbc"), "wb") as f:
            f.write(self.rom_a)
        self.assertErrorAfter(lambda e: e["rom"].update(path="roms/alpha.gbc"), "must be games/alpha/alpha.gbc")

    def test_missing_files(self):
        os.remove(os.path.join(self.site, "games", "alpha", "alpha.gbc"))
        os.remove(os.path.join(self.site, "games", "alpha", "cover.png"))
        errs = self.report()["games"][0]["errors"]
        self.assertTrue(any("ROM file not found" in e for e in errs))
        self.assertTrue(any("cover file not found" in e for e in errs))

    def test_rom_must_pass_acceptance(self):
        bad = make_rom(seed=1, fix_header=False)
        with open(os.path.join(self.site, "games", "alpha", "alpha.gbc"), "wb") as f:
            f.write(bad)
        self.assertErrorAfter(lambda e: e["rom"].update(sha256=hashlib.sha256(bad).hexdigest()),
                              "ROM rejected: header checksum")

    def test_rom_metadata_must_match_file(self):
        self.assertErrorAfter(lambda e: e["rom"].update(sizeBytes=65536), "rom.sizeBytes is 65536")
        self.assertErrorAfter(lambda e: e["rom"].update(sha256="0" * 64), "does not match the file")
        self.assertErrorAfter(lambda e: e["rom"].update(cgb="enhanced"), "header says 'only'")

    def test_duplicate_sha256(self):
        with open(os.path.join(self.site, "games", "beta-two", "beta-two.gbc"), "wb") as f:
            f.write(self.rom_a)
        entries = [self.a, make_entry("beta-two", self.rom_a)]
        write_catalog(self.site, entries)
        r = self.report()
        self.assertFalse(r["ok"])
        self.assertTrue(any("same ROM" in e for e in r["games"][1]["errors"]))

    def test_cover_must_be_160x144_png(self):
        p = os.path.join(self.site, "games", "alpha", "cover.png")
        with open(p, "wb") as f:
            f.write(make_png(160, 160))
        self.assertTrue(any("160x144" in e for e in self.report()["games"][0]["errors"]))
        with open(p, "wb") as f:
            f.write(b"not a png at all, honestly, not at all")
        self.assertTrue(any("not a valid PNG" in e for e in self.report()["games"][0]["errors"]))

    def test_unreferenced_files_warn(self):
        self.write("site/games/alpha/old.gbc", b"x")
        self.write("site/games/stray/cover.png", make_png())
        self.write("site/games/NOTICE.txt", b"notice")
        self.write("site/games/.DS_Store", b"")
        r = self.report()
        self.assertTrue(r["ok"])
        warns = r["catalog"]["warnings"]
        self.assertEqual(len(warns), 2, warns)
        self.assertTrue(any("games/alpha/old.gbc" in w for w in warns))
        self.assertTrue(any("games/stray/cover.png" in w for w in warns))


if __name__ == "__main__":
    unittest.main()
