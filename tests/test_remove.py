"""Removing a live game. tests/admin-cases.json holds removals (a catalog, a slug and the exact
games.json text left); the worker's tests (tests/worker/remove.test.js) run the same cases
through its GitHub commit, so the worker cannot drift from catalog.py and remove_game.py."""

import json
import os
from typing import Any, Dict, Optional, Tuple

from helpers import TempDirTestCase, read_bytes, run_cli
from test_admin_session import SessionCase
from test_publish import CASES, COVER, catalog_text, fixture_rom

import catalog
import localapi
import remove_game
import validate

GOOD = [c for c in CASES["removals"] if "catalogAfter" in c]
ROM_KEYS = {spec["sha256"]: key for key, spec in CASES["roms"].items()}


def write_catalog_site(site: str, text: str) -> None:
    """A site folder with `text` as games.json and every listed game's ROM and cover."""
    os.makedirs(os.path.join(site, "games"), exist_ok=True)
    with open(os.path.join(site, "games.json"), "w", encoding="utf-8", newline="") as f:
        f.write(text)
    for g in json.loads(text)["games"]:
        d = os.path.join(site, "games", g["slug"])
        os.makedirs(d, exist_ok=True)
        with open(os.path.join(d, f"{g['slug']}.gbc"), "wb") as f:
            f.write(fixture_rom(ROM_KEYS[g["rom"]["sha256"]]))
        with open(os.path.join(d, "cover.png"), "wb") as f:
            f.write(COVER)


def entry_of(case: Dict[str, Any]) -> Dict[str, Any]:
    return next(g for g in json.loads(catalog_text(case["catalog"]))["games"] if g["slug"] == case["slug"])


class FixtureTests(TempDirTestCase):
    def test_remove_entry_produces_the_expected_text(self):
        for case in GOOD:
            with self.subTest(case["name"]):
                text = catalog_text(case["catalog"])
                index = catalog.find_index(catalog.load_games(text), case["slug"])
                self.assertEqual(catalog.remove_entry(text, index), "\n".join(case["catalogAfter"]))

    def test_remove_game_py_leaves_the_same_text_and_a_catalog_that_validates(self):
        """The offline way: what the admin page's removal must match."""
        for case in GOOD:
            with self.subTest(case["name"]):
                site = self.path(case["name"].replace(" ", "-"), "site")
                write_catalog_site(site, catalog_text(case["catalog"]))
                code, _, err = run_cli(remove_game.main, [case["slug"], "--yes", "--site-dir", site])
                self.assertEqual(code, 0, err)
                self.assertEqual(read_bytes(os.path.join(site, "games.json")).decode("utf-8"), "\n".join(case["catalogAfter"]))
                self.assertFalse(os.path.exists(os.path.join(site, "games", case["slug"])))
                report = validate.validate_catalog(site)
                self.assertTrue(report["ok"], validate.format_report(report))


class LocalRemoveTests(SessionCase):
    """DELETE /api/admin/games/<slug> on the local API: remove_game.py's edit of the site folder."""

    def use_catalog(self, name: str, extra: Optional[Dict[str, bytes]] = None) -> None:
        for root, dirs, files in os.walk(self.site, topdown=False):
            for n in files:
                os.remove(os.path.join(root, n))
            for n in dirs:
                os.rmdir(os.path.join(root, n))
        write_catalog_site(self.site, catalog_text(name))
        for rel, data in (extra or {}).items():
            path = os.path.join(self.site, *rel.split("/"))
            os.makedirs(os.path.dirname(path), exist_ok=True)
            with open(path, "wb") as f:
                f.write(data)

    def remove(self, slug: str, body: Any = None, token: Optional[str] = "default",
               **kw: Any) -> Tuple[int, Dict[str, str], Any]:
        raw = None if body is None else (body if isinstance(body, bytes) else json.dumps(body).encode())
        headers = {"Content-Type": "application/json"} if body is not None else {}
        tok = None if token is None else (self.api.admin_token if token == "default" else token)
        return self.call("DELETE", f"/api/admin/games/{slug}", token=tok, body=raw, headers=headers, **kw)

    def error(self, result: Tuple[int, Dict[str, str], Any], status: int, code: str, field: Optional[str]) -> None:
        s, _, data = result
        self.assertEqual((s, data["error"]["code"], data["error"]["field"]), (status, code, field), data)

    def games_json(self) -> bytes:
        return read_bytes(os.path.join(self.site, "games.json"))

    def test_fixture_cases(self):
        for case in CASES["removals"]:
            with self.subTest(case["name"]):
                nested = f"games/{case['slug']}/extra/notes.txt"
                neighbour = f"games/{case['slug']}-2/keep.txt"
                self.use_catalog(case["catalog"], {nested: b"more", neighbour: b"keep me"})
                before = self.games_json()
                status, _, data = self.remove(case["slug"])
                if "error" in case:
                    err = case["error"]
                    self.assertEqual((status, data["error"]["code"], data["error"]["field"]),
                                     (err["status"], err["code"], err["field"]), data)
                    self.assertEqual(self.games_json(), before)
                    continue
                entry = entry_of(case)
                self.assertEqual(status, 200, data)
                self.assertEqual(data, {"removed": True, "slug": case["slug"], "title": entry["title"], "commit": None,
                                        "banned": False})
                self.assertEqual(self.games_json().decode("utf-8"), "\n".join(case["catalogAfter"]))
                self.assertFalse(os.path.exists(os.path.join(self.site, "games", case["slug"])), "the whole folder")
                self.assertEqual(read_bytes(os.path.join(self.site, *neighbour.split("/"))), b"keep me")
                self.assertEqual(self.api.bans.all(), {})
                os.remove(os.path.join(self.site, *neighbour.split("/")))
                os.rmdir(os.path.dirname(os.path.join(self.site, *neighbour.split("/"))))
                report = validate.validate_catalog(self.site)
                self.assertTrue(report["ok"], validate.format_report(report))

    def test_a_second_removal_is_unknown_game(self):
        self.use_catalog("two")
        self.assertEqual(self.remove("star-hopper")[0], 200)
        after = self.games_json()
        self.error(self.remove("star-hopper"), 404, "unknown_game", "slug")
        self.assertEqual(self.games_json(), after)

    def test_a_game_without_a_folder_still_leaves_the_catalog(self):
        self.use_catalog("two")
        game_dir = os.path.join(self.site, "games", "star-hopper")
        for n in os.listdir(game_dir):
            os.remove(os.path.join(game_dir, n))
        os.rmdir(game_dir)
        self.assertEqual(self.remove("star-hopper")[0], 200)
        self.assertEqual(self.games_json().decode("utf-8"), catalog_text("one"))

    def test_ban_with_a_reason_and_without(self):
        self.use_catalog("three")
        self.t += 60
        sha = entry_of({"catalog": "three", "slug": "star-hopper"})["rom"]["sha256"]
        status, _, data = self.remove("star-hopper", {"ban": True, "reason": "  “Star Hopper” by Ada Example  "})
        self.assertEqual((status, data["banned"]), (200, True), data)
        self.assertEqual(self.api.bans.all(), {sha: {"at": localapi.iso_timestamp(self.t), "reason": "“Star Hopper” by Ada Example"}})
        _, _, listed = self.call("GET", "/api/admin/bans", token=self.api.admin_token)
        self.assertEqual([b["sha256"] for b in listed["bans"]], [sha])
        # The same ROM can't be sent again.
        status, _, data = self.submit(rom=fixture_rom("hopper"))
        self.assertEqual((status, data["error"]["code"]), (403, "rom_banned"), data)
        old = entry_of({"catalog": "three", "slug": "old-game"})["rom"]["sha256"]
        self.assertEqual(self.remove("old-game", {"ban": True})[2]["banned"], True)
        self.assertEqual(self.api.bans.all()[old], {"at": localapi.iso_timestamp(self.t)})
        status, _, data = self.remove("cafe-senor-unicode-quest", {"ban": False, "reason": "ignored without ban"})
        self.assertEqual((status, data["banned"]), (200, False))
        self.assertEqual(sorted(self.api.bans.all()), sorted([sha, old]))

    def test_a_game_with_no_valid_sha256_is_removed_and_not_banned(self):
        self.use_catalog("two")
        text = self.games_json().decode("utf-8")
        sha = entry_of({"catalog": "two", "slug": "star-hopper"})["rom"]["sha256"]
        with open(os.path.join(self.site, "games.json"), "w", encoding="utf-8", newline="") as f:
            f.write(text.replace(sha, "not-a-hash"))
        status, _, data = self.remove("star-hopper", {"ban": True})
        self.assertEqual((status, data["removed"], data["banned"]), (200, True, False), data)
        self.assertEqual(self.api.bans.all(), {})

    def test_body_checks_come_before_any_change(self):
        self.use_catalog("two")
        before = self.games_json()
        self.error(self.remove("star-hopper", {"ban": "yes"}), 400, "invalid_field", "ban")
        self.error(self.remove("star-hopper", {"ban": None}), 400, "invalid_field", "ban")
        self.error(self.remove("star-hopper", {"ban": True, "reason": "x" * 201}), 400, "invalid_field", "reason")
        self.error(self.remove("star-hopper", {"ban": True, "reason": 7}), 400, "invalid_field", "reason")
        self.error(self.remove("star-hopper", {"ban": True, "sha256": "a" * 64}), 400, "invalid_field", "sha256")
        self.error(self.remove("star-hopper", b"[]"), 400, "invalid_field", None)
        status, _, data = self.call("DELETE", "/api/admin/games/star-hopper", token=self.api.admin_token,
                                    body=b"x" * 1025, headers={"Content-Type": "application/json"})
        self.assertEqual((status, data["error"]["code"]), (413, "too_large"))
        self.assertEqual(self.games_json(), before)
        self.assertEqual(self.api.bans.all(), {})
        self.assertEqual(self.remove("star-hopper", {})[0], 200, "an empty object is fine")

    def test_auth_methods_and_paths(self):
        self.use_catalog("two")
        before = self.games_json()
        self.error(self.remove("star-hopper", token=None), 401, "unauthorized", None)
        self.error(self.remove("star-hopper", {"ban": True}, token="wrong-token-wrong-token"), 401, "unauthorized", None)
        self.error(self.remove("Not_A_Slug", token=None), 401, "unauthorized", None)
        for method in ("GET", "POST", "PUT"):
            status, h, data = self.call(method, "/api/admin/games/star-hopper", token=self.api.admin_token)
            self.assertEqual((status, data["error"]["code"], h.get("allow")), (405, "method_not_allowed", "DELETE"))
        for path in ("/api/admin/games", "/api/admin/games/star-hopper/rom"):
            status, _, data = self.call("DELETE", path, token=self.api.admin_token)
            self.assertEqual((status, data["error"]["code"]), (404, "not_found"), path)
        self.error(self.remove("x" * 49), 400, "invalid_field", "slug")
        self.error(self.remove("star%20hopper"), 400, "invalid_field", "slug")
        self.assertEqual(self.games_json(), before)

    def test_from_the_admin_page_with_the_cookie_and_its_own_origin(self):
        self.use_catalog("two")
        before = self.games_json()
        cookie = self.signed_in_cookie()
        for origin in (None, "https://evil.example", "null"):
            status, _, data = self.req("DELETE", "/api/admin/games/star-hopper", cookie=cookie, origin=origin,
                                       body={"ban": True})
            self.assertEqual((status, data["error"]["code"]), (403, "bad_origin"), origin)
        self.assertEqual(self.games_json(), before)
        self.assertEqual(self.api.bans.all(), {})
        status, _, data = self.req("DELETE", "/api/admin/games/star-hopper", cookie=cookie, body={"ban": True})
        self.assertEqual((status, data["banned"]), (200, True), data)
        status, _, data = self.req("DELETE", "/api/admin/games/old-game", cookie=cookie)
        self.assertEqual((status, data["banned"]), (200, False), data)

    def test_a_catalog_that_cannot_be_read_is_publish_failed(self):
        self.use_catalog("two")
        for text in ("not json", '{"version": 1}', '{"games": {}}'):
            with open(os.path.join(self.site, "games.json"), "w", encoding="utf-8") as f:
                f.write(text)
            self.error(self.remove("star-hopper"), 502, "publish_failed", None)
        self.assertTrue(os.path.isdir(os.path.join(self.site, "games", "star-hopper")))
