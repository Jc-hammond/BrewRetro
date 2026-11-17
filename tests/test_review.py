"""review.py against the local API server."""

import datetime
import hashlib
import http.server
import json
import os
import threading
import unittest
from unittest import mock

from apihelpers import TOKEN, ApiServerCase, good_meta
from helpers import make_png, make_rom, read_bytes, run_cli

import review
import validate


class ReviewTests(ApiServerCase):
    def setUp(self):
        super().setUp()
        self.rom = make_rom(seed=2000, size=64 * 1024, cgb=0x80)
        self.cover = make_png(colour=(200, 10, 10))
        meta = good_meta(sourceUrl="https://example.com/src", concept="A longer idea.", verifiedOnChromatic=True)
        status, _, data = self.submit(meta=meta, rom=self.rom, cover=self.cover)
        self.assertEqual(status, 201, data)
        self.id = data["id"]
        self.catalog = os.path.join(self.site, "games.json")
        env = {"BREW_RETRO_ADMIN_TOKEN": TOKEN, "BREW_RETRO_URL": self.base}
        patcher = mock.patch.dict(os.environ, env)
        patcher.start()
        self.addCleanup(patcher.stop)

    def review(self, *argv):
        return run_cli(review.main, ["--site-dir", self.site, "--pending-dir", self.path("fetched"), *argv])

    def test_list(self):
        self.submit(meta=good_meta(title="A Second Game With A Rather Long Title That Wraps"),
                    rom=make_rom(seed=2001))
        code, out, err = self.review("list")
        self.assertEqual(code, 0, err)
        lines = out.splitlines()
        self.assertTrue(lines[0].startswith("ID"))
        self.assertIn("TITLE", lines[0])
        self.assertIn(self.id, lines[1])
        self.assertIn("Star Hopper", lines[1])
        self.assertIn("64 KB", lines[1])
        self.assertIn("2 pending submissions.", out)
        self.assertNotIn(TOKEN, out + err)
        self.assertNotIn("ada@example.com", out)

    def test_list_empty(self):
        self.api.submissions.delete(self.id)
        code, out, _ = self.review("list")
        self.assertEqual((code, out.strip()), (0, "No pending submissions."))

    def test_show_includes_contact(self):
        code, out, err = self.review("show", self.id)
        self.assertEqual(code, 0, err)
        self.assertIn("ada@example.com", out)
        self.assertIn("private", out)
        self.assertIn(hashlib.sha256(self.rom).hexdigest(), out)
        self.assertIn("Collect every star.", out)
        self.assertNotIn(TOKEN, out + err)

    def test_fetch(self):
        code, out, err = self.review("fetch", self.id)
        self.assertEqual(code, 0, err)
        d = self.path("fetched", self.id)
        self.assertEqual(read_bytes(os.path.join(d, "rom.gbc")), self.rom)
        self.assertEqual(read_bytes(os.path.join(d, "cover.png")), self.cover)
        self.assertEqual(json.loads(read_bytes(os.path.join(d, "record.json")))["id"], self.id)
        self.assertIn(self.id, self.pending_ids())  # fetch does not delete

    def test_fetch_refuses_pending_dir_inside_site(self):
        code, _, err = run_cli(review.main, ["--site-dir", self.site, "--pending-dir",
                                             os.path.join(self.site, "p"), "fetch", self.id])
        self.assertEqual(code, 1)
        self.assertIn("must not be inside the site", err)
        self.assertFalse(os.path.exists(os.path.join(self.site, "p")))

    def test_approve(self):
        code, out, err = self.review("approve", self.id, "--added-at", "2026-11-13")
        self.assertEqual(code, 0, err)
        data = json.loads(read_bytes(self.catalog))
        first = data["games"][0]
        self.assertEqual([g["slug"] for g in data["games"]], ["star-hopper", "old-game"])
        self.assertEqual(first, {
            "slug": "star-hopper", "title": "Star Hopper",
            "description": "Hop between asteroids.\nCollect every star.",
            "creator": {"name": "Ada Example", "url": "https://example.com/ada"},
            "tags": ["arcade", "platformer"], "addedAt": "2026-11-13",
            "rom": {"path": "games/star-hopper/star-hopper.gbc", "sizeBytes": 65536,
                    "sha256": hashlib.sha256(self.rom).hexdigest(), "cgb": "enhanced"},
            "cover": "games/star-hopper/cover.png", "sourceUrl": "https://example.com/src",
            "license": "MIT", "verifiedOnChromatic": True, "concept": "A longer idea.",
        })
        d = os.path.join(self.site, "games", "star-hopper")
        self.assertEqual(read_bytes(os.path.join(d, "star-hopper.gbc")), self.rom)
        self.assertEqual(read_bytes(os.path.join(d, "cover.png")), self.cover)
        self.assertEqual(self.pending_ids(), [])  # remote deleted
        r = validate.validate_catalog(self.site)
        self.assertTrue(r["ok"], validate.format_report(r))
        for line in ("Deleted the remote submission", "tools/serve.py", "Commit the new game and push"):
            self.assertIn(line, out)
        self.assertNotIn(TOKEN, out + err)
        # the private contact email never lands in site/
        for root, _, files in os.walk(self.site):
            for name in files:
                self.assertNotIn(b"ada@example.com", read_bytes(os.path.join(root, name)), name)
        self.assertFalse(os.path.exists(self.path("fetched")))

    def test_approve_default_date_and_custom_slug(self):
        code, _, err = self.review("approve", self.id, "--slug", "hopper")
        self.assertEqual(code, 0, err)
        first = json.loads(read_bytes(self.catalog))["games"][0]
        self.assertEqual(first["slug"], "hopper")
        self.assertEqual(first["addedAt"], datetime.date.today().isoformat())

    def test_approve_dry_run_changes_nothing(self):
        before = read_bytes(self.catalog)
        code, out, err = self.review("approve", self.id, "--dry-run")
        self.assertEqual(code, 0, err)
        self.assertIn('"slug": "star-hopper"', out)
        self.assertEqual(read_bytes(self.catalog), before)
        self.assertFalse(os.path.exists(os.path.join(self.site, "games", "star-hopper")))
        self.assertEqual(self.pending_ids(), [self.id])

    def test_approve_keep_remote(self):
        code, out, err = self.review("approve", self.id, "--keep-remote")
        self.assertEqual(code, 0, err)
        self.assertIn("Kept the remote submission", out)
        self.assertEqual(self.pending_ids(), [self.id])
        self.assertEqual(json.loads(read_bytes(self.catalog))["games"][0]["slug"], "star-hopper")
        # approving again is refused: slug and ROM are both in the catalog now
        before = read_bytes(self.catalog)
        code, _, err = self.review("approve", self.id)
        self.assertEqual(code, 1)
        self.assertIn("already in the catalog", err)
        self.assertEqual(read_bytes(self.catalog), before)
        self.assertEqual(self.pending_ids(), [self.id])
        code, _, err = self.review("approve", self.id, "--slug", "other")
        self.assertEqual(code, 1)
        self.assertIn("this ROM is already in the catalog as 'star-hopper'", err)

    def test_approve_refuses_tampered_rom(self):
        with open(os.path.join(self.pending, self.id, "rom.gbc"), "wb") as f:
            f.write(make_rom(seed=2099, size=64 * 1024, cgb=0x80))
        before = read_bytes(self.catalog)
        code, _, err = self.review("approve", self.id)
        self.assertEqual(code, 1)
        self.assertIn("SHA-256", err)
        self.assertEqual(read_bytes(self.catalog), before)
        self.assertEqual(self.pending_ids(), [self.id])

    def test_approve_revalidates_record_and_cover(self):
        rec_path = os.path.join(self.pending, self.id, "record.json")
        rec = json.loads(read_bytes(rec_path))
        rec["tags"] = ["fps"]
        with open(rec_path, "w") as f:
            json.dump(rec, f)
        code, _, err = self.review("approve", self.id)
        self.assertEqual(code, 1)
        self.assertIn("tags", err)
        rec["tags"] = ["arcade"]
        with open(rec_path, "w") as f:
            json.dump(rec, f)
        with open(os.path.join(self.pending, self.id, "cover.png"), "wb") as f:
            f.write(make_png(10, 10))
        code, _, err = self.review("approve", self.id)
        self.assertEqual(code, 1)
        self.assertIn("160x144", err)
        self.assertEqual(len(json.loads(read_bytes(self.catalog))["games"]), 1)

    def test_approve_unknown_id(self):
        code, _, err = self.review("approve", "abcdef-01234567")
        self.assertEqual(code, 1)
        self.assertIn("404", err)

    def submit_update(self, **meta):
        rom = make_rom(seed=2100, size=64 * 1024)
        cover = make_png(colour=(10, 200, 10))
        status, _, data = self.submit(meta=good_meta(updates="old-game", title="Old Game DX",
                                                     controls="D-pad moves, A jumps.", **meta), rom=rom, cover=cover)
        self.assertEqual(status, 201, data)
        return data["id"], rom, cover

    def test_list_and_show_mark_an_update(self):
        sub_id, _, _ = self.submit_update()
        code, out, err = self.review("list")
        self.assertEqual(code, 0, err)
        self.assertIn("Old Game DX (update of old-game)", out)
        code, out, err = self.review("show", sub_id)
        self.assertEqual(code, 0, err)
        self.assertIn("a new version of this live game: game.html?g=old-game", out)
        self.assertIn("D-pad moves, A jumps.", out)

    def test_approve_an_update_replaces_the_game_in_place(self):
        sub_id, rom, cover = self.submit_update()
        code, out, _ = self.review("approve", sub_id, "--dry-run", "--updated-at", "2026-11-16")
        self.assertEqual(code, 0)
        self.assertIn("Would update 'Old Game DX' as 'old-game'", out)
        self.assertIn('title: "Old Game" -> "Old Game DX"', out)
        self.assertIn(sub_id, self.pending_ids(), "a dry run keeps it")
        code, out, err = self.review("approve", sub_id, "--updated-at", "2026-11-16")
        self.assertEqual(code, 0, err)
        self.assertIn("plays and likes stay", out)
        games = json.loads(read_bytes(self.catalog))["games"]
        self.assertEqual([g["slug"] for g in games], ["old-game"], "replaced, not added")
        entry = games[0]
        self.assertEqual((entry["title"], entry["addedAt"], entry["updatedAt"], entry["controls"]),
                         ("Old Game DX", "2026-11-01", "2026-11-16", "D-pad moves, A jumps."))
        d = os.path.join(self.site, "games", "old-game")
        self.assertEqual(read_bytes(os.path.join(d, "old-game.gbc")), rom)
        self.assertEqual(read_bytes(os.path.join(d, "cover.png")), cover)
        self.assertNotIn(sub_id, self.pending_ids())
        r = validate.validate_catalog(self.site)
        self.assertTrue(r["ok"], validate.format_report(r))

    def test_approve_an_update_refuses_a_slug_and_offers_as_new_when_the_game_is_gone(self):
        sub_id, _, _ = self.submit_update()
        code, _, err = self.review("approve", sub_id, "--slug", "other")
        self.assertEqual(code, 1)
        self.assertIn("keeps its URL name", err)
        code, _, err = self.review("approve", self.id, "--as-new")
        self.assertEqual(code, 1)
        self.assertIn("does not", err)
        with open(self.catalog, "w", encoding="utf-8") as f:
            f.write('{\n  "version": 1,\n  "games": []\n}\n')
        code, _, err = self.review("approve", sub_id)
        self.assertEqual(code, 1)
        self.assertIn("--as-new", err)
        code, out, err = self.review("approve", sub_id, "--as-new", "--added-at", "2026-11-16")
        self.assertEqual(code, 0, err)
        first = json.loads(read_bytes(self.catalog))["games"][0]
        self.assertEqual((first["slug"], first["addedAt"]), ("old-game-dx", "2026-11-16"))
        self.assertNotIn("updatedAt", first)

    def test_reject(self):
        code, _, err = self.review("reject", self.id)
        self.assertEqual(code, 1)
        self.assertIn("--yes", err)
        self.assertEqual(self.pending_ids(), [self.id])
        code, out, err = self.review("reject", self.id, "--yes")
        self.assertEqual(code, 0, err)
        self.assertEqual(self.pending_ids(), [])
        code, _, err = self.review("reject", self.id, "--yes")
        self.assertEqual(code, 1)
        self.assertIn("404", err)

    def test_list_shows_the_flag_count(self):
        self.submit(meta=good_meta(title="Flagged One", description="Write to me at ada@example.com."),
                    rom=make_rom(seed=2002))
        code, out, err = self.review("list")
        self.assertEqual(code, 0, err)
        lines = out.splitlines()
        self.assertIn("FLAGS", lines[0])
        flagged = next(line for line in lines if "Flagged One" in line)
        self.assertRegex(flagged, r"KB\s+1\s+Flagged One")
        self.assertRegex(next(line for line in lines if "Star Hopper" in line), r"KB\s+-\s+Star Hopper")
        self.assertIn("2 pending submissions (1 flagged for a closer look", out)

    def test_show_prints_flags_and_the_checklist(self):
        code, out, _ = self.review("show", self.id)
        self.assertIn("flags  none", out)
        self.assertIn("[ ] Play it", out)
        self.assertIn("[ ] It is the uploader's own work", out)
        s, _, data = self.submit(meta=good_meta(description="Call 0161 496 0000 now.", sourceUrl="https://bit.ly/x"),
                                 rom=make_rom(seed=2003))
        code, out, err = self.review("show", data["id"])
        self.assertEqual(code, 0, err)
        self.assertIn("2 flags", out)
        self.assertIn("contact_info in description: Looks like it contains a phone number.", out)
        self.assertIn("link in sourceUrl: The link goes through a link shortener", out)

    def test_reject_with_ban(self):
        code, _, err = self.review("reject", self.id, "--yes", "--reason", "Stolen")
        self.assertEqual(code, 1)
        self.assertIn("only goes with --ban", err)
        self.assertEqual(self.pending_ids(), [self.id])
        sha = hashlib.sha256(self.rom).hexdigest()
        code, out, err = self.review("reject", self.id, "--yes", "--ban", "--reason", "Stolen art")
        self.assertEqual(code, 0, err)
        self.assertIn(f"Banned ROM {sha}.", out)
        self.assertEqual(self.pending_ids(), [])
        self.assertEqual(self.api.bans.all()[sha]["reason"], "Stolen art")
        status, _, data = self.submit(rom=self.rom)
        self.assertEqual((status, data["error"]["code"]), (403, "rom_banned"))
        self.assertNotIn(TOKEN, out + err)

    def test_bans_ban_unban(self):
        code, out, _ = self.review("bans")
        self.assertEqual((code, out.strip()), (0, "No banned ROMs."))
        for bad in ("abc", "g" * 64):
            with mock.patch.object(review.AdminClient, "request", side_effect=AssertionError("no request")):
                code, _, err = self.review("ban", bad)
            self.assertEqual(code, 1)
            self.assertIn("not a SHA-256", err)
        sha = "AB" * 32
        code, out, err = self.review("ban", sha, "--reason", "Removed from the library")
        self.assertEqual(code, 0, err)
        self.assertIn(f"Banned ROM {sha.lower()}", out)
        code, out, _ = self.review("bans")
        self.assertIn(sha.lower(), out)
        self.assertIn("Removed from the library", out)
        self.assertIn("1 banned ROM.", out)
        code, _, err = self.review("unban", sha)
        self.assertEqual(code, 1)
        self.assertIn("--yes", err)
        code, out, err = self.review("unban", sha, "--yes")
        self.assertEqual(code, 0, err)
        self.assertEqual(self.api.bans.all(), {})
        code, _, err = self.review("unban", sha, "--yes")
        self.assertEqual(code, 1)
        self.assertIn("404", err)
        self.assertNotIn(TOKEN, out + err)

    def test_reports_report_dismiss(self):
        code, out, _ = self.review("reports")
        self.assertEqual((code, out.strip()), (0, "No open reports."))
        body = json.dumps({"slug": "old-game", "reason": "not_original", "details": "This is from another game.\nSee the title screen.",
                           "contactEmail": "reporter@example.com"}).encode()
        status, _, data = self.call("POST", "/api/reports", token=None, body=body,
                                    headers={"Content-Type": "application/json"})
        self.assertEqual(status, 201, data)
        rep_id = data["id"]
        code, out, err = self.review("reports")
        self.assertEqual(code, 0, err)
        self.assertIn(rep_id, out)
        self.assertIn("old-game", out)
        self.assertIn("not_original", out)
        self.assertNotIn("reporter@example.com", out)
        self.assertIn("1 open report.", out)
        code, out, err = self.review("report", rep_id)
        self.assertEqual(code, 0, err)
        self.assertIn("reporter@example.com  (private: never publish)", out)
        self.assertIn("This is from another game.\n" + " " * 11 + "See the title screen.", out)
        code, _, err = self.review("report", "nope")
        self.assertEqual(code, 1)
        self.assertIn("not a report id", err)
        code, _, err = self.review("dismiss", rep_id)
        self.assertEqual(code, 1)
        self.assertIn("--yes", err)
        code, out, err = self.review("dismiss", rep_id, "--yes")
        self.assertEqual(code, 0, err)
        self.assertIn(f"Dismissed and deleted report {rep_id}.", out)
        self.assertEqual(self.review("reports")[1].strip(), "No open reports.")
        self.assertNotIn(TOKEN, out + err)

    def test_feedback_show_done(self):
        code, out, _ = self.review("feedback")
        self.assertEqual((code, out.strip()), (0, "No feedback waiting."))
        body = json.dumps({"kinds": ["bug", "feature"], "details": "The search box loses focus.\nOn every page.",
                           "contactEmail": "sender@example.com",
                           "context": {"page": "/index.html?q=x", "userAgent": "Test/1.0", "viewport": "390x844",
                                       "standalone": True}}).encode()
        status, _, data = self.call("POST", "/api/feedback", token=None, body=body,
                                    headers={"Content-Type": "application/json"})
        self.assertEqual(status, 201, data)
        item_id = data["id"]
        code, out, err = self.review("feedback")
        self.assertEqual(code, 0, err)
        self.assertIn(item_id, out)
        self.assertIn("bug, feature", out)
        self.assertIn("The search box loses focus. On every page.", out)
        self.assertNotIn("sender@example.com", out)
        self.assertIn("1 waiting.", out)
        code, out, err = self.review("feedback-show", item_id)
        self.assertEqual(code, 0, err)
        self.assertIn("sender@example.com  (private: never publish)", out)
        self.assertIn("/index.html?q=x", out)
        self.assertIn("Test/1.0", out)
        self.assertIn("installed on the home screen", out)
        self.assertIn("The search box loses focus.\n" + " " * 12 + "On every page.", out)
        code, _, err = self.review("feedback-show", "nope")
        self.assertEqual(code, 1)
        self.assertIn("not a feedback id", err)
        code, _, err = self.review("feedback-done", item_id)
        self.assertEqual(code, 1)
        self.assertIn("--yes", err)
        code, out, err = self.review("feedback-done", item_id, "--yes")
        self.assertEqual(code, 0, err)
        self.assertIn(f"Marked done and deleted feedback {item_id}.", out)
        self.assertEqual(self.review("feedback")[1].strip(), "No feedback waiting.")
        self.assertNotIn(TOKEN, out + err)

    def test_bad_ids_are_refused_before_any_request(self):
        for bad in ("../x", "ABCDEF-01234567", "abcdef-01234567/rom"):
            with mock.patch.object(review.AdminClient, "request", side_effect=AssertionError("no request")):
                code, _, err = self.review("show", bad)
            self.assertEqual(code, 1)
            self.assertIn("not a submission id", err)

    def test_bad_and_missing_token(self):
        with mock.patch.dict(os.environ, {"BREW_RETRO_ADMIN_TOKEN": "wrong-token-but-long-enough"}):
            code, out, err = self.review("list")
        self.assertEqual(code, 1)
        self.assertIn("401", err)
        self.assertIn("BREW_RETRO_ADMIN_TOKEN", err)
        self.assertNotIn("wrong-token-but-long-enough", out + err)
        with mock.patch.dict(os.environ, {"BREW_RETRO_ADMIN_TOKEN": ""}):
            code, _, err = self.review("list")
        self.assertEqual(code, 1)
        self.assertIn("Set the admin token", err)

    def test_token_is_not_a_command_line_flag(self):
        code, _, err = self.review("--token", TOKEN, "list")
        self.assertNotEqual(code, 0)

    def test_admin_disabled_message(self):
        self.api.admin_token = "short"
        code, _, err = self.review("list")
        self.assertEqual(code, 1)
        self.assertIn("admin_disabled", err)
        self.assertIn("ADMIN_TOKEN", err)

    def test_network_failure_and_timeout(self):
        port = self.port
        self.server.shutdown()
        self.server.server_close()
        code, _, err = self.review("--url", f"http://127.0.0.1:{port}", "list")
        self.assertEqual(code, 1)
        self.assertIn("Cannot reach", err)
        with mock.patch("review.urllib.request.OpenerDirector.open", side_effect=TimeoutError()):
            code, _, err = self.review("--timeout", "0.5", "list")
        self.assertEqual(code, 1)
        self.assertIn("Timed out after 0.5s", err)

    def test_user_agent_and_auth_header(self):
        seen = {}
        real = review.urllib.request.OpenerDirector.open

        def spy(opener, req, *a, **kw):
            seen["ua"] = req.get_header("User-agent")
            seen["timeout"] = kw.get("timeout")
            return real(opener, req, *a, **kw)

        with mock.patch("review.urllib.request.OpenerDirector.open", spy):
            self.assertEqual(self.review("list")[0], 0)
        self.assertTrue(seen["ua"].startswith("BrewRetro-review/"))
        self.assertEqual(seen["timeout"], review.DEFAULT_TIMEOUT)

    def test_https_rule(self):
        for url in ("http://example.com", "http://10.0.0.5:8113", "ftp://example.com", "example.com",
                    "http://localhost.example.com"):
            with self.subTest(url=url):
                with mock.patch.object(review.AdminClient, "request", side_effect=AssertionError("no request")):
                    code, _, err = self.review("--url", url, "list")
                self.assertEqual(code, 1)
                self.assertIn("https", err)
        for url in ("https://playbrewretro.com", "http://localhost:8113", "http://127.0.0.1:8113/"):
            self.assertTrue(review.check_base_url(url).startswith(url.rstrip("/")))
        with mock.patch.dict(os.environ, {"BREW_RETRO_URL": ""}):
            code, _, err = self.review("list")
        self.assertEqual(code, 1)
        self.assertIn("BREW_RETRO_URL", err)

    def test_redirects_are_not_followed(self):
        class Redirect(http.server.BaseHTTPRequestHandler):
            def do_GET(self):
                self.send_response(302)
                self.send_header("Location", "http://127.0.0.1:1/steal")
                self.end_headers()

            def log_message(self, *a):
                pass

        srv = http.server.HTTPServer(("127.0.0.1", 0), Redirect)
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        self.addCleanup(srv.server_close)
        self.addCleanup(srv.shutdown)
        code, _, err = self.review("--url", f"http://127.0.0.1:{srv.server_address[1]}", "list")
        self.assertEqual(code, 1)
        self.assertIn("redirected", err)


if __name__ == "__main__":
    unittest.main()
