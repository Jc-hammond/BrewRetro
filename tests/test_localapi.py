"""The local HTTP API (localapi.py behind serve.py), driven over real HTTP."""

import contextlib
import hashlib
import http.client
import io
import json
import os
import unittest
from unittest import mock

from apihelpers import TOKEN, ApiServerCase, good_meta, multipart
from helpers import make_png, make_rom, read_bytes

import gbrom
import localapi
import submission
from rules import ID_RE


def err(data):
    return data["error"]["code"], data["error"]["field"]


class SubmitTests(ApiServerCase):
    def test_success_stores_record_rom_and_cover(self):
        rom = make_rom(seed=501, size=64 * 1024, cgb=0x80, title=b"HOPPER")
        cover = make_png(colour=(1, 2, 3))
        status, h, data = self.submit(meta=good_meta(concept="  Line one\nline two  "), rom=rom, cover=cover)
        self.assertEqual(status, 201, data)
        self.assertEqual(h["cache-control"], "no-store")
        self.assertTrue(h["content-type"].startswith("application/json"))
        self.assertNotIn("access-control-allow-origin", h)
        sub_id = data["id"]
        self.assertRegex(sub_id, ID_RE)
        self.assertEqual(self.pending_ids(), [sub_id])
        d = os.path.join(self.pending, sub_id)
        self.assertEqual(sorted(os.listdir(d)), ["cover.png", "record.json", "rom.gbc"])
        self.assertEqual(read_bytes(os.path.join(d, "rom.gbc")), rom)
        self.assertEqual(read_bytes(os.path.join(d, "cover.png")), cover)
        with open(os.path.join(d, "record.json"), encoding="utf-8") as f:
            rec = json.load(f)
        self.assertEqual(list(rec), ["id", "receivedAt", "title", "description", "creator", "tags", "license",
                                     "concept", "verifiedOnChromatic", "contactEmail", "rom", "cover"])
        self.assertEqual(rec["id"], sub_id)
        self.assertRegex(rec["receivedAt"], r"^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$")
        self.assertEqual(rec["creator"], {"name": "Ada Example", "url": "https://example.com/ada"})
        self.assertEqual(rec["concept"], "Line one\nline two")
        self.assertNotIn("sourceUrl", rec)  # empty optional omitted
        self.assertEqual(rec["rom"], {"sizeBytes": 65536, "sha256": hashlib.sha256(rom).hexdigest(),
                                      "cgb": "enhanced", "headerTitle": "HOPPER"})
        self.assertEqual(rec["cover"], {"sizeBytes": len(cover)})
        self.assertEqual([n for n in os.listdir(self.pending) if n.startswith(".")], [])

    def test_an_update_and_a_how_to_play_line(self):
        """`updates` (a live game's URL name) and `controls` take their places in the record and
        the summary, as the worker's buildRecord; the ROM must still be new."""
        rom = make_rom(seed=502)
        meta = good_meta(updates="old-game", controls="  D-pad moves, A jumps.  ")
        status, _, data = self.submit(meta=meta, rom=rom)
        self.assertEqual(status, 201, data)
        with open(os.path.join(self.pending, data["id"], "record.json"), encoding="utf-8") as f:
            rec = json.load(f)
        self.assertEqual(list(rec), ["id", "receivedAt", "updates", "title", "description", "controls", "creator", "tags",
                                     "license", "verifiedOnChromatic", "contactEmail", "rom", "cover"])
        self.assertEqual((rec["updates"], rec["controls"]), ("old-game", "D-pad moves, A jumps."))
        s, _, listing = self.call("GET", "/api/admin/submissions")
        self.assertEqual(listing["submissions"][0]["updates"], "old-game")
        # the very ROM that is live is still a duplicate, update or not
        status, _, data = self.submit(meta=good_meta(updates="old-game"), rom=self.live_rom)
        self.assertEqual((status, err(data)), (409, ("duplicate", "rom")))
        # an empty choice is a new game
        status, _, data = self.submit(meta=good_meta(updates="", controls=""), rom=make_rom(seed=503))
        self.assertEqual(status, 201, data)
        with open(os.path.join(self.pending, data["id"], "record.json"), encoding="utf-8") as f:
            self.assertNotIn("updates", json.load(f))

    def test_too_large_and_missing_length(self):
        status, h, body = self.raw("POST", "/api/submissions", headers={
            "Content-Length": str(5 * 1024 * 1024 + 1), "Content-Type": "multipart/form-data; boundary=x"})
        self.assertEqual(status, 413)
        self.assertEqual(err(json.loads(body)), ("too_large", None))
        # no Content-Length at all (chunked)
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=10)
        conn.putrequest("POST", "/api/submissions")
        conn.putheader("Transfer-Encoding", "chunked")
        conn.endheaders()
        r = conn.getresponse()
        self.assertEqual(r.status, 413)
        self.assertEqual(json.loads(r.read())["error"]["code"], "too_large")
        conn.close()
        self.assertEqual(self.pending_ids(), [])

    def test_body_at_exactly_the_limit_is_read(self):
        ctype, body = multipart([("meta", b"[]", None)])
        body = body + b"\r\n" * ((5 * 1024 * 1024 - len(body)) // 2)  # epilogue padding is legal
        status, _, data = self.call("POST", "/api/submissions", token=None, body=body,
                                    headers={"Content-Type": ctype})
        self.assertEqual(status, 400)
        self.assertEqual(err(data), ("invalid_field", "meta"))

    def test_not_multipart(self):
        status, _, data = self.call("POST", "/api/submissions", token=None, body=b'{"a":1}',
                                    headers={"Content-Type": "application/json"})
        self.assertEqual(status, 400)
        self.assertEqual(data["error"]["code"], "invalid_field")

    def test_honeypot_looks_like_success_and_stores_nothing(self):
        status, _, data = self.submit(website="http://spam.example")
        self.assertEqual(status, 201)
        self.assertRegex(data["id"], ID_RE)
        self.assertEqual(self.pending_ids(), [])
        # even an invalid submission gets a fake success when the honeypot is filled
        status, _, data = self.submit(meta={"nope": 1}, website="x")
        self.assertEqual(status, 201)
        self.assertEqual(self.pending_ids(), [])

    def test_meta_rules(self):
        cases = [
            (b"not json", "meta"),
            (b"[1,2]", "meta"),
            (good_meta(title="   "), "title"),
            (good_meta(title="x" * 61), "title"),
            (good_meta(title="Tab\there"), "title"),
            (good_meta(title="Two\nlines"), "title"),
            (good_meta(description=""), "description"),
            (good_meta(description="x" * 281), "description"),
            (good_meta(description="bell\x07"), "description"),
            (good_meta(description="cr\r\nlf"), "description"),
            (good_meta(controls="x" * 161), "controls"),
            (good_meta(controls="One line\nnot two"), "controls"),
            (good_meta(controls="Tab\there"), "controls"),
            (good_meta(controls=7), "controls"),
            (good_meta(creatorName=None), "creatorName"),
            (good_meta(creatorName="x" * 41), "creatorName"),
            (good_meta(creatorUrl="javascript:alert(1)"), "creatorUrl"),
            (good_meta(creatorUrl="https://example.com/" + "x" * 200), "creatorUrl"),
            (good_meta(creatorUrl="ftp://example.com"), "creatorUrl"),
            (good_meta(tags=[]), "tags"),
            (good_meta(tags=["arcade", "rpg", "puzzle", "racing"]), "tags"),
            (good_meta(tags=["fps"]), "tags"),
            (good_meta(tags=["arcade", 7]), "tags"),
            (good_meta(tags="arcade"), "tags"),
            (good_meta(sourceUrl="http://"), "sourceUrl"),
            (good_meta(license="x" * 41), "license"),
            (good_meta(concept="x" * 601), "concept"),
            (good_meta(verifiedOnChromatic="yes"), "verifiedOnChromatic"),
            (good_meta(contactEmail=""), "contactEmail"),
            (good_meta(contactEmail="not-an-email"), "contactEmail"),
            (good_meta(contactEmail="a@" + "b" * 120 + ".com"), "contactEmail"),
            (good_meta(confirmOriginal=False), "confirmOriginal"),
            (good_meta(confirmOriginal="true"), "confirmOriginal"),
            (good_meta(updates="Old Game"), "updates"),
            (good_meta(updates="x" * 49), "updates"),
            (good_meta(updates=["old-game"]), "updates"),
            (good_meta(updates="not-in-the-library"), "updates"),
            # first failing field in table order wins
            (good_meta(title="", contactEmail="bad"), "title"),
            (good_meta(updates="nope-not-here", title=""), "title"),
            (good_meta(updates="Bad Shape", title=""), "updates"),
        ]
        for meta, field in cases:
            with self.subTest(field=field, meta=meta if isinstance(meta, bytes) else None):
                status, h, data = self.submit(meta=meta)
                self.assertEqual(status, 400, data)
                self.assertEqual(err(data), ("invalid_field", field))
                self.assertIsInstance(data["error"]["message"], str)
        status, _, data = self.submit(omit=("meta",))
        self.assertEqual(err(data), ("invalid_field", "meta"))
        self.assertEqual(self.pending_ids(), [])

    def test_tags_are_tidied_and_verified_defaults_to_false_like_the_worker(self):
        meta = good_meta(tags=[" Arcade ", "arcade", "PUZZLE"])
        del meta["verifiedOnChromatic"]
        status, _, data = self.submit(meta=meta, rom=make_rom(seed=611))
        self.assertEqual(status, 201, data)
        with open(os.path.join(self.pending, data["id"], "record.json"), encoding="utf-8") as f:
            record = json.load(f)
        self.assertEqual(record["tags"], ["arcade", "puzzle"])
        self.assertIs(record["verifiedOnChromatic"], False)

    def test_blank_honeypot_is_not_a_bot_like_the_worker(self):
        status, _, data = self.submit(website="   ", rom=make_rom(seed=612))
        self.assertEqual(status, 201, data)
        self.assertEqual(self.pending_ids(), [data["id"]])

    def test_unreadable_catalog_does_not_block_submissions_like_the_worker(self):
        os.remove(os.path.join(self.site, "games.json"))
        with contextlib.redirect_stderr(io.StringIO()) as captured:
            status, _, data = self.submit(rom=make_rom(seed=613))
        self.assertEqual(status, 201, data)
        self.assertIn("duplicate check skipped", captured.getvalue())

    def test_admin_token_header_tolerates_extra_spaces_like_the_worker(self):
        for header, expected in ((f"Bearer   {TOKEN}  ", 200), (f"Bearer{TOKEN}", 401), (f"bearer {TOKEN}", 401)):
            with self.subTest(header=header):
                status, _, _ = self.call("GET", "/api/admin/submissions", token=None,
                                         headers={"Authorization": header})
                self.assertEqual(status, expected)

    def test_lengths_count_utf16_units_like_javascript(self):
        self.assertEqual(self.submit(meta=good_meta(title="\U0001F680" * 30))[0], 201)
        status, _, data = self.submit(meta=good_meta(title="\U0001F680" * 31), rom=make_rom(seed=502))
        self.assertEqual(err(data), ("invalid_field", "title"))

    def test_rom_rules(self):
        cases = [
            (make_rom(seed=3, size=16 * 1024), "power of two"),
            (make_rom(seed=3, size=48 * 1024), "power of two"),
            (make_rom(seed=3, logo=False), "logo"),
            (make_rom(seed=3, fix_header=False), "checksum"),
            (make_rom(seed=3, cgb=0x00), "CGB flag"),
            (make_rom(seed=3, rom_size_code=1), "header says"),
            (b"", "No ROM"),
        ]
        for rom, needle in cases:
            with self.subTest(needle=needle):
                status, _, data = self.submit(rom=rom)
                self.assertEqual(status, 400, data)
                self.assertEqual(err(data), ("invalid_rom", "rom"))
                self.assertIn(needle, data["error"]["message"])
        status, _, data = self.submit(omit=("rom",))
        self.assertEqual(err(data), ("invalid_rom", "rom"))
        # a 4 MiB ROM is accepted (largest allowed; body stays under 5 MiB)
        status, _, data = self.submit(rom=make_rom(seed=4, size=4 * 1024 * 1024))
        self.assertEqual(status, 201, data)

    def test_rom_over_4_mib_rejected_even_though_the_catalog_allows_it(self):
        # An 8 MiB ROM cannot fit under the 5 MiB body guard, so check the shared rule directly.
        rom = make_rom(seed=3, size=8 * 1024 * 1024)
        self.assertEqual(localapi.check_rom.__module__, "submission")
        with self.assertRaises(submission.SubmissionError) as cm:
            submission.check_rom(rom)
        self.assertEqual((cm.exception.code, cm.exception.field), ("invalid_rom", "rom"))
        self.assertIn("4 MiB", cm.exception.message)
        self.assertTrue(gbrom.parse_rom(rom, filename="a.gbc").accepted)

    def test_cover_rules(self):
        cases = [
            (b"not a png at all, just some bytes padding padding", "PNG"),
            (make_png(80, 72), "160x144"),
            (make_png() + b"\0" * (200 * 1024), "200 KB"),
        ]
        for cover, needle in cases:
            with self.subTest(needle=needle):
                status, _, data = self.submit(cover=cover)
                self.assertEqual(status, 400)
                self.assertEqual(err(data), ("invalid_cover", "cover"))
                self.assertIn(needle, data["error"]["message"])
        status, _, data = self.submit(omit=("cover",))
        self.assertEqual(err(data), ("invalid_cover", "cover"))
        # exactly 200 KB is fine
        cover = make_png()
        status, _, data = self.submit(cover=cover + b"\0" * (200 * 1024 - len(cover)))
        self.assertEqual(status, 201, data)

    def test_check_order_meta_before_rom_before_cover(self):
        status, _, data = self.submit(meta=good_meta(title=""), rom=b"x", cover=b"y")
        self.assertEqual(err(data), ("invalid_field", "title"))
        status, _, data = self.submit(rom=b"x", cover=b"y")
        self.assertEqual(err(data)[0], "invalid_rom")

    def test_duplicates(self):
        status, _, data = self.submit(rom=self.live_rom)
        self.assertEqual(status, 409)
        self.assertEqual(data["error"]["code"], "duplicate")
        rom = make_rom(seed=600)
        self.assertEqual(self.submit(rom=rom)[0], 201)
        status, _, data = self.submit(rom=rom, ip="198.51.100.1")
        self.assertEqual(status, 409)
        self.assertEqual(data["error"]["code"], "duplicate")
        self.assertEqual(len(self.pending_ids()), 1)

    def test_rate_limit_per_client_per_day(self):
        for i in range(10):
            self.assertEqual(self.submit(rom=make_rom(seed=700 + i))[0], 201)
        status, _, data = self.submit(rom=make_rom(seed=799))
        self.assertEqual(status, 429)
        self.assertEqual(err(data), ("rate_limited", None))
        # a signed-in admin is not limited, and without the token that route is closed
        self.assertEqual(self.submit(rom=make_rom(seed=798), admin=True)[0], 201)
        self.assertEqual(self.call("POST", "/api/admin/submissions", token=None, body=b"")[0], 401)
        # rate limit is checked before the body is validated
        status, _, data = self.submit(meta=b"garbage")
        self.assertEqual(status, 429)
        # another client is fine; failed and honeypot submissions do not count
        for _ in range(3):
            self.submit(meta=good_meta(title=""), ip="198.51.100.2")
            self.submit(website="x", ip="198.51.100.2")
        self.assertEqual(self.submit(rom=make_rom(seed=800), ip="198.51.100.2")[0], 201)
        # only a hash of ip+day is kept, never the raw IP
        self.assertTrue(all("203.0.113.7" not in k for k in self.api.rate))
        self.assertTrue(all(k.startswith("rl:") for k in self.api.rate))

    def test_queue_full(self):
        with mock.patch.object(localapi, "QUEUE_MAX", 2):
            self.assertEqual(self.submit(rom=make_rom(seed=900), ip="10.0.0.1")[0], 201)
            self.assertEqual(self.submit(rom=make_rom(seed=901), ip="10.0.0.2")[0], 201)
            status, _, data = self.submit(rom=make_rom(seed=902), ip="10.0.0.3")
        self.assertEqual(status, 503)
        self.assertEqual(err(data), ("queue_full", None))
        self.assertEqual(len(self.pending_ids()), 2)

    def test_unknown_routes_and_methods(self):
        for method, path, status, code in [
            ("GET", "/api/nope", 404, "not_found"),
            ("GET", "/api/", 404, "not_found"),
            ("GET", "/api/submissions", 405, "method_not_allowed"),
            ("PUT", "/api/submissions", 405, "method_not_allowed"),
            ("PUT", "/api/admin/submissions", 405, "method_not_allowed"),
            ("POST", "/api/admin/submissions/abcdef-01234567", 405, "method_not_allowed"),
            ("DELETE", "/api/admin/submissions/abcdef-01234567/rom", 405, "method_not_allowed"),
            ("GET", "/api/admin/submissions/abcdef-01234567/other", 404, "not_found"),
        ]:
            with self.subTest(method=method, path=path):
                s, h, data = self.call(method, path, body=b"" if method in ("POST", "PUT") else None)
                self.assertEqual(s, status)
                self.assertEqual(data["error"]["code"], code)
                self.assertEqual(h["cache-control"], "no-store")
                if status == 405:
                    self.assertIn("allow", h)

    def test_static_files_still_served_and_worker_hidden(self):
        s, h, body = self.raw("GET", "/games.json")
        self.assertEqual(s, 200)
        self.assertEqual(h["cache-control"], "no-store")
        with open(os.path.join(self.site, "_worker.js"), "w") as f:
            f.write("export default {}")
        self.assertEqual(self.raw("GET", "/_worker.js")[0], 404)
        self.assertEqual(self.raw("GET", "/api")[0], 404)  # not under /api/, so a static miss


class AdminTests(ApiServerCase):
    def setUp(self):
        super().setUp()
        self.rom = make_rom(seed=1000)
        self.cover = make_png(colour=(9, 9, 9))
        status, _, data = self.submit(rom=self.rom, cover=self.cover)
        self.assertEqual(status, 201)
        self.id = data["id"]

    def test_list_show_files_delete(self):
        rom2 = make_rom(seed=1001)
        second = self.submit(meta=good_meta(title="Second"), rom=rom2)[2]["id"]
        s, h, data = self.call("GET", "/api/admin/submissions")
        self.assertEqual(s, 200)
        self.assertEqual([x["id"] for x in data["submissions"]], [self.id, second])
        self.assertEqual(data["submissions"][0], {
            "id": self.id, "title": "Star Hopper", "creatorName": "Ada Example",
            "receivedAt": data["submissions"][0]["receivedAt"], "sizeBytes": len(self.rom),
            "sha256": hashlib.sha256(self.rom).hexdigest(), "flags": 0, "updates": None})
        s, h, rec = self.call("GET", f"/api/admin/submissions/{self.id}")
        self.assertEqual(s, 200)
        self.assertEqual(rec["contactEmail"], "ada@example.com")
        s, h, body = self.call("GET", f"/api/admin/submissions/{self.id}/rom")
        self.assertEqual((s, h["content-type"], body), (200, "application/octet-stream", self.rom))
        self.assertEqual(h["cache-control"], "no-store")
        s, h, body = self.call("GET", f"/api/admin/submissions/{self.id}/cover")
        self.assertEqual((s, h["content-type"], body), (200, "image/png", self.cover))
        s, _, data = self.call("DELETE", f"/api/admin/submissions/{self.id}")
        self.assertEqual((s, data), (200, {"deleted": True}))
        self.assertEqual(self.pending_ids(), [second])
        for path in ("", "/rom", "/cover"):
            s, _, data = self.call("GET", f"/api/admin/submissions/{self.id}{path}")
            self.assertEqual((s, data["error"]["code"]), (404, "not_found"))
        s, _, data = self.call("DELETE", f"/api/admin/submissions/{self.id}")
        self.assertEqual((s, data["error"]["code"]), (404, "not_found"))
        # a deleted ROM can be submitted again
        self.assertEqual(self.submit(rom=self.rom, ip="10.1.1.1")[0], 201)

    def test_auth_required_on_every_admin_route(self):
        routes = [("GET", "/api/admin/submissions"), ("GET", f"/api/admin/submissions/{self.id}"),
                  ("GET", f"/api/admin/submissions/{self.id}/rom"),
                  ("GET", f"/api/admin/submissions/{self.id}/cover"),
                  ("DELETE", f"/api/admin/submissions/{self.id}")]
        for method, path in routes:
            for token, headers in ((None, None), ("wrong-token-0123456789", None),
                                   (TOKEN[:-1], None), (None, {"Authorization": TOKEN}),
                                   (None, {"Authorization": "Basic " + TOKEN}), ("", None)):
                with self.subTest(method=method, path=path, token=token, headers=headers):
                    s, _, data = self.call(method, path, token=token, headers=headers)
                    self.assertEqual(s, 401)
                    self.assertEqual(err(data), ("unauthorized", None))
        self.assertEqual(self.pending_ids(), [self.id])

    def test_bad_ids_and_traversal(self):
        bad = ["..", "...", "%2e%2e", "..%2f..%2fsite", "ABCDEF-01234567", "abcde-01234567",
               "abcdefghijklm-01234567", "abcdef-0123456", "abcdef-0123456g", "abcdef_01234567",
               "abcdef-01234567%00", "abcdef-01234567.json"]
        for b in bad:
            for method, suffix in (("GET", ""), ("GET", "/rom"), ("GET", "/cover"), ("DELETE", "")):
                with self.subTest(id=b, method=method, suffix=suffix):
                    s, _, data = self.call(method, f"/api/admin/submissions/{b}{suffix}")
                    self.assertEqual(s, 404)
                    self.assertEqual(data["error"]["code"], "not_found")
        for path in ("/api/admin/submissions/../../games.json", "/api/admin/submissions/x/../../etc",
                     "/api/admin/submissions//rom"):
            s, h, data = self.call("GET", path)
            self.assertEqual(s, 404)
        self.assertTrue(os.path.isfile(os.path.join(self.site, "games.json")))
        self.assertEqual(self.pending_ids(), [self.id])
        # unauthenticated callers cannot even probe ids
        s, _, data = self.call("GET", "/api/admin/submissions/..", token=None)
        self.assertEqual(s, 401)

    def test_store_refuses_bad_ids_directly(self):
        for b in ("../site", "/etc", "abcdef-01234567/../../x"):
            with self.assertRaises(localapi.ApiError):
                self.api.submissions._dir(b)


class FieldLimitTests(unittest.TestCase):
    def test_the_how_to_play_limit_is_the_same_everywhere(self):
        from rules import CONTROLS_MAX
        site = os.path.join(os.path.dirname(localapi.__file__), "..", "site")

        def text(*rel):
            with open(os.path.join(site, *rel), encoding="utf-8") as f:
                return f.read()

        self.assertIn(f"const CONTROLS_MAX = {CONTROLS_MAX};", text("_worker.js"))
        self.assertIn(f"  controls: {CONTROLS_MAX},", text("assets", "js", "contract.js"))
        self.assertIn(f'id="controls" name="controls" maxlength="{CONTROLS_MAX}"', text("upload.html"))


class OverviewTests(ApiServerCase):
    """GET /api/admin/overview, as the worker's (tests/worker/overview.test.js)."""

    def test_counts_usage_and_setup(self):
        s, h, data = self.call("GET", "/api/admin/overview")
        self.assertEqual((s, h["cache-control"]), (200, "no-store"))
        today = data["usage"]["day"]
        self.assertEqual(data, {
            "pending": 0, "oldestPendingAt": None, "reports": 0, "feedback": 0, "bans": 0,
            "usage": {"day": today, "estimate": None, "limit": 100000, "sampled": False},
            "setup": {"publishing": True, "publishTarget": "site-folder", "email": False},
        })
        first = self.submit(rom=make_rom(seed=7001), ip="10.9.0.1")[2]["id"]
        self.submit(rom=make_rom(seed=7002), ip="10.9.0.2")
        report = json.dumps({"slug": "old-game", "reason": "broken", "website": ""}).encode()
        s, _, _ = self.call("POST", "/api/reports", token=None, body=report,
                            headers={"Content-Type": "application/json", "CF-Connecting-IP": "10.8.0.1"})
        self.assertEqual(s, 201)
        for i in range(2):
            feedback = json.dumps({"kinds": ["bug"], "details": "The search box loses focus.", "website": ""}).encode()
            s, _, _ = self.call("POST", "/api/feedback", token=None, body=feedback,
                                headers={"Content-Type": "application/json", "CF-Connecting-IP": f"10.7.0.{i}"})
            self.assertEqual(s, 201)
        ban = json.dumps({"sha256": "ab" * 32}).encode()
        self.assertEqual(self.call("POST", "/api/admin/bans", body=ban, headers={"Content-Type": "application/json"})[0], 200)
        _, _, data = self.call("GET", "/api/admin/overview")
        _, _, rec = self.call("GET", f"/api/admin/submissions/{first}")
        self.assertEqual((data["pending"], data["oldestPendingAt"], data["reports"], data["feedback"], data["bans"]),
                         (2, rec["receivedAt"], 1, 2, 1))
        self.assertNotIn(TOKEN, json.dumps(data))

    def test_admin_only_and_get_only(self):
        for token in (None, "wrong-token-0123456789"):
            s, _, data = self.call("GET", "/api/admin/overview", token=token)
            self.assertEqual((s, err(data)), (401, ("unauthorized", None)))
        s, h, data = self.call("POST", "/api/admin/overview", body=b"{}", headers={"Content-Type": "application/json"})
        self.assertEqual((s, h.get("allow"), data["error"]["code"]), (405, "GET", "method_not_allowed"))
        self.assertEqual(self.call("GET", "/api/admin/overview/x")[0], 404)

    def test_meter_limit_matches_the_worker(self):
        with open(os.path.join(os.path.dirname(localapi.__file__), "..", "site", "_worker.js"), encoding="utf-8") as f:
            self.assertIn(f"export const DAILY_REQUEST_LIMIT = {localapi.DAILY_REQUEST_LIMIT};", f.read())


class AdminDisabledTests(ApiServerCase):
    token = "short"

    def test_short_token_disables_admin(self):
        for method, path in (("GET", "/api/admin/submissions"), ("GET", "/api/admin/submissions/abcdef-01234567"),
                             ("DELETE", "/api/admin/submissions/abcdef-01234567")):
            for token in ("short", None):
                s, _, data = self.call(method, path, token=token)
                self.assertEqual(s, 503)
                self.assertEqual(err(data), ("admin_disabled", None))
        # submissions still work
        self.assertEqual(self.submit()[0], 201)


class AdminUnsetTests(ApiServerCase):
    token = None

    def test_unset_token_disables_admin(self):
        s, _, data = self.call("GET", "/api/admin/submissions", token="")
        self.assertEqual((s, data["error"]["code"]), (503, "admin_disabled"))


class MultipartTests(unittest.TestCase):
    def test_binary_parts_survive_exactly(self):
        payload = bytes(range(256)) * 4 + b"\r\n--notboundary\r\n\r\n" + b"\r\n"
        ctype, body = multipart([("rom", payload, "a.gbc"), ("meta", "é".encode(), None)], boundary="XyZ")
        parts = localapi.parse_multipart(ctype, body)
        self.assertEqual(parts["rom"], (payload, "a.gbc"))
        self.assertEqual(parts["meta"], ("é".encode(), None))

    def test_malformed(self):
        for ctype, body in (("multipart/form-data", b"--x\r\n"), ("text/plain", b""),
                            ("multipart/form-data; boundary=x", b"--x\r\nno-headers"),
                            ("multipart/form-data; boundary=x", b"nothing here")):
            with self.assertRaises(ValueError):
                localapi.parse_multipart(ctype, body)


if __name__ == "__main__":
    unittest.main()
