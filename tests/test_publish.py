"""Publishing an approved submission. tests/admin-cases.json holds submission records and the
games.json text and files they must produce; the worker's tests (tests/worker/publish.test.js)
run the same cases through its GitHub commit, so the worker cannot drift from add_game.py."""

import base64
import hashlib
import json
import os
import shutil
from typing import Any, Dict, List, Optional, Tuple

from apihelpers import ApiServerCase
from helpers import ROOT, TempDirTestCase, read_bytes

import add_game
import gbrom
import localapi
import validate
from submission import check_cover, check_meta, check_rom, record_meta

with open(os.path.join(ROOT, "tests", "admin-cases.json"), encoding="utf-8") as _f:
    CASES = json.load(_f)
COVER = base64.b64decode(CASES["cover"])
GOOD = [c for c in CASES["cases"] if "expect" in c]
BAD = [c for c in CASES["cases"] if "error" in c]


def fixture_rom(key: str) -> bytes:
    """The ROM for a spec in the fixture, built as tests/worker/harness.js makeRom builds it."""
    spec = CASES["roms"][key]
    size = spec["size"]
    b = bytearray(size)
    b[0x104:0x134] = gbrom.NINTENDO_LOGO
    title = spec["title"].encode("ascii")[:15]
    b[0x134:0x134 + len(title)] = title
    b[0x143] = spec["cgb"]
    b[0x148] = (size // 32768).bit_length() - 1
    b[0x14D] = gbrom.compute_header_checksum(bytes(b))
    for i in range(4):
        b[0x150 + i] = (spec["seed"] >> (8 * i)) & 0xFF
    assert hashlib.sha256(b).hexdigest() == spec["sha256"], key
    return bytes(b)


def catalog_text(name: str) -> str:
    return "\n".join(CASES["catalogs"][name])


def write_fixture_site(site: str, catalog: str) -> None:
    """A site folder with the fixture catalog and the files of the fixture's games listed in it."""
    os.makedirs(os.path.join(site, "games"), exist_ok=True)
    with open(os.path.join(site, "games.json"), "w", encoding="utf-8", newline="") as f:
        f.write(catalog)
    listed = {g["slug"] for g in json.loads(catalog)["games"]}
    for game in (g for g in CASES["oldGames"] if g["slug"] in listed):
        d = os.path.join(site, "games", game["slug"])
        os.makedirs(d, exist_ok=True)
        with open(os.path.join(d, f"{game['slug']}.gbc"), "wb") as f:
            f.write(fixture_rom(game["rom"]))
        with open(os.path.join(d, "cover.png"), "wb") as f:
            f.write(COVER)


def listing(site: str) -> List[str]:
    out = []
    for dirpath, _, names in os.walk(site):
        out += [os.path.relpath(os.path.join(dirpath, n), os.path.dirname(site)).replace(os.sep, "/") for n in names]
    return sorted(out)


class FixtureTests(TempDirTestCase):
    def test_roms_and_session_vector(self):
        for key in CASES["roms"]:
            self.assertFalse(gbrom.parse_rom(fixture_rom(key), filename="x.gbc").errors, key)
        s = CASES["session"]
        self.assertEqual(localapi.session_value(s["token"], s["expiryMs"]), s["value"])

    def test_add_game_produces_the_expected_entry_text_and_files(self):
        """The path review.py approve takes: the record's fields re-checked, then add_game."""
        for case in GOOD:
            with self.subTest(case["name"]):
                site = self.path(case["name"].replace(" ", "-"), "site")
                write_fixture_site(site, catalog_text(case["catalog"]))
                rom = fixture_rom(case["rom"])
                meta = check_meta(record_meta(case["record"]))
                check_rom(rom)
                check_cover(COVER)
                fields = add_game.fields_from_meta(meta, case["body"]["addedAt"], case["body"].get("slug"))
                plan = add_game.plan_game(site, fields, rom, "rom.gbc", COVER, "fixture")
                expect = case["expect"]
                self.assertEqual(plan["entry"], expect["entry"])
                self.assertEqual(list(plan["entry"]), list(expect["entry"]), "key order")
                self.assertEqual(plan["catalog_text"], "\n".join(expect["catalogAfter"]))
                before = set(listing(site))
                add_game.apply(plan, site)
                self.assertEqual(sorted(set(listing(site)) - before), sorted(expect["files"][:2]))

    def test_every_expected_catalog_passes_validate(self):
        """The deploy build runs validate.py: what a publish commits must pass it."""
        for case in GOOD:
            with self.subTest(case["name"]):
                site = self.path(case["name"].replace(" ", "-"), "site")
                write_fixture_site(site, "\n".join(case["expect"]["catalogAfter"]))
                slug = case["expect"]["slug"]
                d = os.path.join(site, "games", slug)
                os.makedirs(d)
                with open(os.path.join(d, f"{slug}.gbc"), "wb") as f:
                    f.write(fixture_rom(case["rom"]))
                with open(os.path.join(d, "cover.png"), "wb") as f:
                    f.write(COVER)
                report = validate.validate_catalog(site)
                self.assertTrue(report["ok"], validate.format_report(report))
                self.assertEqual(report["catalog"]["warnings"], [])


class LocalPublishTests(ApiServerCase):
    """POST /api/admin/submissions/<id>/publish on the local API: add_game.py on the site folder."""

    def use_catalog(self, name: str) -> None:
        shutil.rmtree(os.path.join(self.site, "games"))
        write_fixture_site(self.site, catalog_text(name))

    def seed(self, case: Dict[str, Any], rom: Optional[bytes] = None) -> str:
        record = case["record"]
        self.api.submissions.save(record, fixture_rom(case["rom"]) if rom is None else rom, COVER)
        return record["id"]

    def publish(self, sub_id: str, body: Any = None, **kw: Any) -> Tuple[int, Dict[str, str], Any]:
        raw = b"" if body is None else json.dumps(body).encode()
        headers = {"Content-Type": "application/json"} if body is not None else {}
        return self.call("POST", f"/api/admin/submissions/{sub_id}/publish", body=raw, headers=headers, **kw)

    def test_fixture_cases(self):
        for case in CASES["cases"]:
            with self.subTest(case["name"]):
                self.use_catalog(case["catalog"])
                before = read_bytes(os.path.join(self.site, "games.json"))
                sub_id = self.seed(case)
                status, _, data = self.publish(sub_id, case["body"])
                if "error" in case:
                    err = case["error"]
                    self.assertEqual((status, data["error"]["code"], data["error"]["field"]),
                                     (err["status"], err["code"], err["field"]), data)
                    self.assertEqual(read_bytes(os.path.join(self.site, "games.json")), before)
                    self.assertIn(sub_id, self.pending_ids(), "kept for another try")
                    self.api.submissions.delete(sub_id)
                    continue
                expect = case["expect"]
                self.assertEqual(status, 200, data)
                self.assertEqual(data, {"published": True, "slug": expect["slug"], "commit": None,
                                        "alreadyPublished": False, "updated": False})
                self.assertEqual(read_bytes(os.path.join(self.site, "games.json")).decode("utf-8"),
                                 "\n".join(expect["catalogAfter"]))
                for rel in expect["files"]:
                    self.assertTrue(os.path.isfile(os.path.join(self.tmp, rel)), rel)
                slug = expect["slug"]
                self.assertEqual(read_bytes(os.path.join(self.site, "games", slug, f"{slug}.gbc")), fixture_rom(case["rom"]))
                self.assertEqual(read_bytes(os.path.join(self.site, "games", slug, "cover.png")), COVER)
                self.assertNotIn(sub_id, self.pending_ids(), "the submission is removed, as review.py approve does")
                report = validate.validate_catalog(self.site)
                self.assertTrue(report["ok"], validate.format_report(report))

    def test_retry_after_a_publish_that_did_not_clean_up_finishes_it(self):
        case = GOOD[0]
        self.use_catalog("one")
        sub_id = self.seed(case)
        self.assertEqual(self.publish(sub_id, case["body"])[0], 200)
        after = read_bytes(os.path.join(self.site, "games.json"))
        self.seed(case)  # as if the clean-up had failed
        status, _, data = self.publish(sub_id, {"addedAt": "2026-12-01", "slug": "something-else"})
        self.assertEqual(status, 200, data)
        self.assertEqual(data, {"published": True, "slug": "star-hopper", "commit": None, "alreadyPublished": True,
                                "updated": False})
        self.assertEqual(read_bytes(os.path.join(self.site, "games.json")), after, "not added twice")
        self.assertEqual(self.pending_ids(), [])

    def test_an_existing_game_folder_takes_the_slug(self):
        case = GOOD[0]
        self.use_catalog("one")
        os.makedirs(os.path.join(self.site, "games", "star-hopper"))
        status, _, data = self.publish(self.seed(case), case["body"])
        self.assertEqual((status, data["error"]["code"], data["error"]["field"]), (409, "slug_taken", "slug"))

    def test_an_empty_post_uses_the_title_slug_and_today(self):
        case = GOOD[1]
        self.use_catalog("one")
        status, _, data = self.publish(self.seed(case))
        self.assertEqual((status, data["slug"]), (200, "cafe-senor-unicode-quest"), data)
        entry = json.loads(read_bytes(os.path.join(self.site, "games.json")))["games"][0]
        self.assertEqual(entry["addedAt"], localapi.utc_day(self.api.now()))

    def test_a_rom_that_no_longer_matches_its_record_is_not_published(self):
        case = GOOD[0]
        self.use_catalog("one")
        rom = bytearray(fixture_rom(case["rom"]))
        rom[0x200] ^= 1
        status, _, data = self.publish(self.seed(case, bytes(rom)), case["body"])
        self.assertEqual((status, data["error"]["code"]), (422, "invalid_submission"), data)
        self.assertIn("does not match its record", data["error"]["message"])

    def test_text_that_fails_the_upload_rules_is_not_published(self):
        case = json.loads(json.dumps(GOOD[0]))
        case["record"]["creator"]["url"] = "http://example.com/plain-http"
        self.use_catalog("one")
        status, _, data = self.publish(self.seed(case), case["body"])
        self.assertEqual((status, data["error"]["code"]), (422, "invalid_submission"), data)
        self.assertIn("creatorUrl", data["error"]["message"])

    def test_method_auth_id_and_body_checks(self):
        path = "/api/admin/submissions/mh1a2b3c-0000aaaa/publish"
        status, h, data = self.call("GET", path)
        self.assertEqual((status, data["error"]["code"], h.get("allow")), (405, "method_not_allowed", "POST"))
        self.assertEqual(self.call("POST", path, token="wrong-token-wrong-token")[0], 401)
        status, _, data = self.call("POST", "/api/admin/submissions/NOT-AN-ID/publish")
        self.assertEqual((status, data["error"]["code"]), (404, "not_found"))
        self.assertEqual(self.publish("mh1a2b3c-0000aaaa", {})[0], 404, "no such submission")
        status, _, data = self.publish("mh1a2b3c-0000aaaa", {"slug": "ok", "extra": 1})
        self.assertEqual((status, data["error"]["field"]), (400, "extra"))
        self.assertEqual(self.publish("mh1a2b3c-0000aaaa", {"slug": None})[2]["error"]["field"], "slug")
        status, _, data = self.call("POST", path, body=b"x" * 1025,
                                    headers={"Content-Type": "application/json", "Content-Length": "1025"})
        self.assertEqual((status, data["error"]["code"]), (413, "too_large"))


# --- Updates: a new version of a live game ---------------------------------------------------

UPDATES = CASES["updates"]
GOOD_UPDATES = [c for c in UPDATES if "expect" in c]
UPDATE_COVER = base64.b64decode(CASES["updateCover"])


def write_update_site(site: str, catalog: str) -> None:
    """The fixture site, plus files for every listed game the fixture has no files for (as a real
    site would have), so validate.py can run on what an update leaves."""
    write_fixture_site(site, catalog)
    shas = {spec["sha256"]: key for key, spec in CASES["roms"].items()}
    for g in json.loads(catalog)["games"]:
        d = os.path.join(site, "games", g["slug"])
        if not os.path.isdir(d):
            os.makedirs(d)
            with open(os.path.join(d, f"{g['slug']}.gbc"), "wb") as f:
                f.write(fixture_rom(shas[g["rom"]["sha256"]]))
            with open(os.path.join(d, "cover.png"), "wb") as f:
                f.write(COVER)


def plan_fixture_update(site: str, case: Dict[str, Any]) -> Dict[str, Any]:
    """The path review.py approve takes for an update: the record re-checked, then plan_update."""
    meta = check_meta(record_meta(case["record"]))
    fields = add_game.fields_from_meta(meta, "", meta["updates"])
    fields.updated_at = case["body"]["updatedAt"]
    return add_game.plan_update(site, fields, meta["updates"], fixture_rom(case["rom"]), UPDATE_COVER)


class UpdateFixtureTests(TempDirTestCase):
    def test_plan_update_keeps_slug_and_added_at_and_replaces_the_rest(self):
        for case in GOOD_UPDATES:
            with self.subTest(case["name"]):
                site = self.path(case["name"][:20].replace(" ", "-"), "site")
                write_update_site(site, catalog_text(case["catalog"]))
                old = next(g for g in json.loads(catalog_text(case["catalog"]))["games"] if g["slug"] == case["record"]["updates"])
                plan = plan_fixture_update(site, case)
                expect = case["expect"]
                self.assertEqual(plan["entry"], expect["entry"])
                self.assertEqual(list(plan["entry"]), list(expect["entry"]), "key order")
                self.assertEqual((plan["entry"]["slug"], plan["entry"]["addedAt"]), (old["slug"], old["addedAt"]))
                self.assertEqual(plan["entry"]["updatedAt"], case["body"]["updatedAt"])
                self.assertEqual(plan["catalog_text"], "\n".join(expect["catalogAfter"]))
                add_game.apply_update(plan, site)
                slug = expect["slug"]
                self.assertEqual(read_bytes(os.path.join(site, "games", slug, f"{slug}.gbc")), fixture_rom(case["rom"]))
                self.assertEqual(read_bytes(os.path.join(site, "games", slug, "cover.png")), UPDATE_COVER)
                report = validate.validate_catalog(site)
                self.assertTrue(report["ok"], validate.format_report(report))
                self.assertEqual(report["catalog"]["warnings"], [], "no file left behind")

    def test_replace_entry_leaves_every_other_byte(self):
        from catalog import CatalogError, replace_entry
        for case in GOOD_UPDATES:
            text = catalog_text(case["catalog"])
            index = [g["slug"] for g in json.loads(text)["games"]].index(case["expect"]["slug"])
            self.assertEqual(replace_entry(text, index, case["expect"]["entry"]), "\n".join(case["expect"]["catalogAfter"]))
        with self.assertRaises(CatalogError):
            replace_entry(catalog_text("one"), 1, GOOD_UPDATES[0]["expect"]["entry"])

    def test_a_game_that_is_gone_cannot_be_updated(self):
        case = next(c for c in UPDATES if "error" in c)
        site = self.path("site")
        write_update_site(site, catalog_text(case["catalog"]))
        with self.assertRaises(add_game.AddError) as cm:
            plan_fixture_update(site, case)
        self.assertIn("not in the catalog", str(cm.exception))


class LocalUpdateTests(ApiServerCase):
    """An update through POST /api/admin/submissions/<id>/publish on the local API."""

    publish = LocalPublishTests.publish

    def use_catalog(self, name: str) -> None:
        shutil.rmtree(os.path.join(self.site, "games"))
        write_update_site(self.site, catalog_text(name))

    def seed(self, case: Dict[str, Any], rom: Optional[bytes] = None) -> str:
        record = case["record"]
        self.api.submissions.save(record, fixture_rom(case["rom"]) if rom is None else rom, UPDATE_COVER)
        return record["id"]

    def test_fixture_cases(self):
        for case in UPDATES:
            with self.subTest(case["name"]):
                self.use_catalog(case["catalog"])
                before = read_bytes(os.path.join(self.site, "games.json"))
                sub_id = self.seed(case)
                status, _, data = self.publish(sub_id, case["body"])
                if "error" in case:
                    err = case["error"]
                    self.assertEqual((status, data["error"]["code"], data["error"]["field"]),
                                     (err["status"], err["code"], err["field"]), data)
                    self.assertEqual(read_bytes(os.path.join(self.site, "games.json")), before)
                    self.assertIn(sub_id, self.pending_ids(), "kept, to publish as a new game")
                    self.api.submissions.delete(sub_id)
                    continue
                expect = case["expect"]
                self.assertEqual(status, 200, data)
                self.assertEqual(data, {"published": True, "slug": expect["slug"], "commit": None,
                                        "alreadyPublished": False, "updated": True})
                self.assertEqual(read_bytes(os.path.join(self.site, "games.json")).decode("utf-8"),
                                 "\n".join(expect["catalogAfter"]))
                slug = expect["slug"]
                self.assertEqual(read_bytes(os.path.join(self.site, "games", slug, f"{slug}.gbc")), fixture_rom(case["rom"]))
                self.assertEqual(read_bytes(os.path.join(self.site, "games", slug, "cover.png")), UPDATE_COVER)
                self.assertNotIn(sub_id, self.pending_ids(), "the submission is removed, as for a new game")
                report = validate.validate_catalog(self.site)
                self.assertTrue(report["ok"], validate.format_report(report))

    def test_retry_after_a_publish_that_did_not_clean_up_finishes_it(self):
        case = GOOD_UPDATES[0]
        self.use_catalog(case["catalog"])
        sub_id = self.seed(case)
        self.assertEqual(self.publish(sub_id, case["body"])[0], 200)
        after = read_bytes(os.path.join(self.site, "games.json"))
        self.seed(case)  # as if the clean-up had failed
        status, _, data = self.publish(sub_id, {"updatedAt": "2026-12-01"})
        self.assertEqual(status, 200, data)
        self.assertEqual(data, {"published": True, "slug": "old-game", "commit": None, "alreadyPublished": True,
                                "updated": True})
        self.assertEqual(read_bytes(os.path.join(self.site, "games.json")), after, "not applied twice")
        self.assertEqual(self.pending_ids(), [])

    def test_a_gone_game_can_be_published_as_a_new_one_instead(self):
        case = next(c for c in UPDATES if "error" in c)
        self.use_catalog(case["catalog"])
        sub_id = self.seed(case)
        self.assertEqual(self.publish(sub_id, case["body"])[0], 404)
        status, _, data = self.publish(sub_id, {"asNew": True, "addedAt": "2026-11-16"})
        self.assertEqual(status, 200, data)
        self.assertEqual(data, {"published": True, "slug": "star-hopper", "commit": None, "alreadyPublished": False,
                                "updated": False})
        first = json.loads(read_bytes(os.path.join(self.site, "games.json")))["games"][0]
        self.assertEqual((first["slug"], first["addedAt"]), ("star-hopper", "2026-11-16"))
        self.assertNotIn("updatedAt", first)

    def test_the_body_must_fit_an_update(self):
        case = GOOD_UPDATES[0]
        self.use_catalog(case["catalog"])
        sub_id = self.seed(case)
        for body, field in (({"slug": "old-game"}, "slug"), ({"addedAt": "2026-11-16"}, "addedAt"),
                            ({"updatedAt": "2026-10-31"}, "updatedAt"), ({"updatedAt": "2026-02-30"}, "updatedAt"),
                            ({"asNew": "yes"}, "asNew")):
            status, _, data = self.publish(sub_id, body)
            self.assertEqual((status, data["error"]["code"], data["error"]["field"]), (400, "invalid_field", field), body)
        self.assertIn(sub_id, self.pending_ids())
        status, _, data = self.publish(sub_id)  # an empty POST: today
        self.assertEqual((status, data["updated"]), (200, True), data)
        entry = json.loads(read_bytes(os.path.join(self.site, "games.json")))["games"][1]
        self.assertEqual(entry["updatedAt"], localapi.utc_day(self.api.now()))

    def test_updated_at_is_only_for_an_update(self):
        case = GOOD[0]
        self.use_catalog("one")
        self.api.submissions.save(case["record"], fixture_rom(case["rom"]), COVER)
        sub_id = case["record"]["id"]
        status, _, data = self.publish(sub_id, {"updatedAt": "2026-11-16"})
        self.assertEqual((status, data["error"]["field"]), (400, "updatedAt"), data)

    def test_old_files_under_other_names_go_in_the_same_edit(self):
        case = GOOD_UPDATES[0]
        text = catalog_text(case["catalog"]).replace('"cover": "games/old-game/cover.png"', '"cover": "games/old-game/art.png"')
        shutil.rmtree(os.path.join(self.site, "games"))
        write_update_site(self.site, text)
        os.rename(os.path.join(self.site, "games", "old-game", "cover.png"), os.path.join(self.site, "games", "old-game", "art.png"))
        status, _, data = self.publish(self.seed(case), case["body"])
        self.assertEqual(status, 200, data)
        self.assertEqual(sorted(os.listdir(os.path.join(self.site, "games", "old-game"))), ["cover.png", "old-game.gbc"])
        report = validate.validate_catalog(self.site)
        self.assertTrue(report["ok"], validate.format_report(report))
