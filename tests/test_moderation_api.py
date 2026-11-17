"""The moderation rules and routes of the local API: text rules and flags on submissions, ROM bans,
reports. Statuses, codes, messages and record shapes must match site/_worker.js (and its tests in
tests/worker/moderation.test.js and reports.test.js). The innocent placeholder lists from
tests/moderation-cases.json stand in for the real word lists."""

import hashlib
import json
import os
from typing import Any, Dict, Optional, Tuple

from apihelpers import ApiServerCase, good_meta
from helpers import make_png, make_rom
from test_moderation import CASES, NOTES

from moderation import WordFilter

BANNED = "This ROM was removed from the library and can't be submitted again."


class ModerationCase(ApiServerCase):
    def setUp(self):
        super().setUp()
        self.api.words = WordFilter(**CASES["lists"])

    def error(self, result: Tuple[int, Dict[str, str], Any], status: int, code: str, field: Optional[str]) -> str:
        s, _, data = result
        self.assertEqual((s, data["error"]["code"], data["error"]["field"]), (status, code, field), data)
        return data["error"]["message"]

    def post_json(self, path: str, body: Any, ip: str = "203.0.113.7", token: Optional[str] = None,
                  headers: Optional[Dict[str, str]] = None) -> Tuple[int, Dict[str, str], Any]:
        raw = body if isinstance(body, bytes) else json.dumps(body).encode()
        h = {"Content-Type": "application/json", "CF-Connecting-IP": ip}
        h.update(headers or {})
        return self.call("POST", path, token=token, body=raw, headers=h)

    def record(self, sub_id: str) -> Dict[str, Any]:
        with open(os.path.join(self.pending, sub_id, "record.json"), encoding="utf-8") as f:
            return json.load(f)


class SubmissionRuleTests(ModerationCase):
    FIELDS = (("title", "title", "Title"), ("description", "description", "Description"),
              ("controls", "how-to-play line", "How to play"),
              ("creatorName", "creator name", "Creator name"), ("license", "license", "License"),
              ("concept", "concept", "Concept"))

    def test_blocked_words_are_refused_without_echoing_the_text(self):
        for field, label, _ in self.FIELDS:
            for bad in ("Big GR4PE time", "Kiwi  B I R D S"):
                result = self.submit(meta=good_meta(**{field: bad}))
                msg = self.error(result, 400, "content_rejected", field)
                self.assertEqual(msg, f"Please choose different wording for the {label}.")
                text = json.dumps(result[2]).lower()
                self.assertNotIn("grape", text)
                self.assertNotIn("kiwi", text)
        self.assertEqual(self.pending_ids(), [])

    def test_blocked_rom_header_title(self):
        result = self.submit(rom=make_rom(seed=600, title=b"GRAPE QUEST"))
        self.assertEqual(self.error(result, 400, "content_rejected", "rom"),
                         "This ROM's built-in title contains language we can't list.")
        self.error(self.submit(rom=make_rom(seed=600, title=b"GRAPE"), cover=make_png(1, 1)), 400, "content_rejected", "rom")

    def test_hidden_characters(self):
        bad = ("zero" + chr(0x200B) + "width", chr(0x202E) + "evil", "a" + chr(0x200D) + "b",
               "pu" + chr(0xE000) + "a", "q" + chr(0x300) + chr(0x301) + chr(0x302))
        for field, _, label in self.FIELDS:
            for value in bad:
                msg = self.error(self.submit(meta=good_meta(**{field: value})), 400, "invalid_field", field)
                self.assertEqual(msg, f"{label} contains invisible or unusual characters. Please retype it.")

    def test_emoji_sequences_and_nfc(self):
        family = chr(0x1F468) + chr(0x200D) + chr(0x1F469) + chr(0x200D) + chr(0x1F467)
        desc = "a" + chr(0x300) + chr(0x301) + chr(0x302)
        s, _, data = self.submit(meta=good_meta(title=f"Family {family}", description=desc))
        self.assertEqual(s, 201, data)
        self.assertEqual(self.record(data["id"])["description"], chr(0xE0) + chr(0x301) + chr(0x302))

    def test_links_must_be_https(self):
        for field, label in (("creatorUrl", "Creator link"), ("sourceUrl", "Source link")):
            for url in ("http://example.com", "ftp://example.com", "example.com", "https://", "javascript:alert(1)"):
                msg = self.error(self.submit(meta=good_meta(**{field: url})), 400, "invalid_field", field)
                self.assertEqual(msg, f"{label} must be an https:// link.")
            self.error(self.submit(meta=good_meta(**{field: "https://u:p@example.com"})), 400, "invalid_field", field)

    def test_every_flag_type_in_field_order(self):
        meta = good_meta(title="Zorbo Turnip Kart", description="Mail ada@example.com for radish tips.",
                         controls="A is radish, B asks ada@example.com.", creatorName="Turnip Fan", creatorUrl="https://192.168.1.20/me", sourceUrl="https://bit.ly/src",
                         license="Radish License", concept="Call +44 20 7946 0958 any time.")
        s, _, data = self.submit(meta=meta, rom=make_rom(seed=601, title=b"MEGA QUEST"))
        self.assertEqual(s, 201, data)
        self.assertEqual(self.record(data["id"])["flags"], [
            {"type": "language", "field": "title", "note": 'Contains crude language ("turnip").'},
            {"type": "commercial_title", "field": "title",
             "note": 'Looks like the name of a commercial game or publisher ("zorbo").'},
            {"type": "language", "field": "description", "note": 'Contains crude language ("radish").'},
            {"type": "contact_info", "field": "description", "note": NOTES["email"]},
            {"type": "language", "field": "controls", "note": 'Contains crude language ("radish").'},
            {"type": "contact_info", "field": "controls", "note": NOTES["email"]},
            {"type": "language", "field": "creatorName", "note": 'Contains crude language ("turnip").'},
            {"type": "link", "field": "creatorUrl", "note": NOTES["ip"]},
            {"type": "link", "field": "sourceUrl", "note": NOTES["shortener"]},
            {"type": "language", "field": "license", "note": 'Contains crude language ("radish").'},
            {"type": "contact_info", "field": "concept", "note": NOTES["phone"]},
            {"type": "commercial_title", "field": "rom",
             "note": 'Looks like the name of a commercial game or publisher ("mega quest").'},
        ])
        self.assertEqual(list(self.record(data["id"]))[-2:], ["cover", "flags"])
        s, _, listing = self.call("GET", "/api/admin/submissions")
        self.assertEqual(listing["submissions"][0]["flags"], 12)

    def test_no_flags_key_when_clean(self):
        s, _, data = self.submit()
        self.assertEqual(s, 201)
        self.assertNotIn("flags", self.record(data["id"]))
        self.assertEqual(self.call("GET", "/api/admin/submissions")[2]["submissions"][0]["flags"], 0)

    def test_real_lists_by_default(self):
        self.api.words = WordFilter.from_worker(os.path.join(os.path.dirname(__file__), "..", "site", "_worker.js"))
        s, _, data = self.submit(meta=good_meta(title="Grape Escape"))
        self.assertEqual(s, 201, data)


class BanTests(ModerationCase):
    def ban(self, sha: str, reason: Optional[str] = None, **kw: Any):
        body: Dict[str, Any] = {"sha256": sha}
        if reason is not None:
            body["reason"] = reason
        return self.post_json("/api/admin/bans", body, token=kw.get("token", "test-admin-token-0123456789"))

    def test_banned_rom_is_refused_and_ban_beats_duplicate(self):
        rom = make_rom(seed=700)
        sha = hashlib.sha256(rom).hexdigest()
        s, _, data = self.ban(sha, "Not theirs")
        self.assertEqual((s, data), (200, {"banned": True}))
        self.assertEqual(self.error(self.submit(rom=rom), 403, "rom_banned", "rom"), BANNED)
        self.error(self.submit(rom=rom, cover=make_png(2, 2)), 403, "rom_banned", "rom")  # before the cover
        # The live catalog's ROM, once banned, is refused as banned rather than as a duplicate.
        self.ban(hashlib.sha256(self.live_rom).hexdigest())
        self.error(self.submit(rom=self.live_rom), 403, "rom_banned", "rom")
        # A pending ROM too.
        pending = make_rom(seed=701)
        self.assertEqual(self.submit(rom=pending)[0], 201)
        self.ban(hashlib.sha256(pending).hexdigest())
        self.error(self.submit(rom=pending, ip="198.51.100.2"), 403, "rom_banned", "rom")
        # The ROM's own rules and its header title come first.
        grape = make_rom(seed=702, title=b"GRAPE")
        self.ban(hashlib.sha256(grape).hexdigest())
        self.error(self.submit(rom=grape), 400, "content_rejected", "rom")
        self.error(self.submit(rom=make_rom(seed=700, fix_header=False)), 400, "invalid_rom", "rom")

    def test_admin_routes(self):
        a, b = "a" * 64, "B" * 64
        self.assertEqual(self.call("GET", "/api/admin/bans")[2], {"bans": []})
        self.ban(a, "  Stolen art  ")
        self.ban(b)
        s, _, data = self.call("GET", "/api/admin/bans")
        self.assertEqual(s, 200)
        self.assertEqual([(x["sha256"], x["reason"]) for x in data["bans"]], [(a, "Stolen art"), ("b" * 64, None)])
        self.assertEqual(list(data["bans"][0]), ["sha256", "at", "reason"])
        self.assertLessEqual(data["bans"][0]["at"], data["bans"][1]["at"], "oldest first")
        self.ban(a, "Re-banned")  # overwrites
        reasons = {x["sha256"]: x["reason"] for x in self.call("GET", "/api/admin/bans")[2]["bans"]}
        self.assertEqual(reasons[a], "Re-banned")

    def test_add_list_lift(self):
        a = "c" * 64
        self.ban(a)
        s, _, data = self.call("DELETE", f"/api/admin/bans/{a}")
        self.assertEqual((s, data), (200, {"deleted": True}))
        self.error(self.call("DELETE", f"/api/admin/bans/{a}"), 404, "not_found", None)
        self.error(self.call("DELETE", f"/api/admin/bans/{'A' * 64}"), 404, "not_found", None)
        self.error(self.call("DELETE", "/api/admin/bans/zz"), 404, "not_found", None)

    def test_body_validation(self):
        for sha in (None, "", "a" * 63, "g" * 64, 5):
            body = {} if sha is None else {"sha256": sha}
            self.error(self.post_json("/api/admin/bans", body, token="test-admin-token-0123456789"),
                       400, "invalid_field", "sha256")
        tok = "test-admin-token-0123456789"
        self.error(self.post_json("/api/admin/bans", {"sha256": "a" * 64, "reason": "x" * 201}, token=tok),
                   400, "invalid_field", "reason")
        self.error(self.post_json("/api/admin/bans", {"sha256": "a" * 64, "extra": 1}, token=tok),
                   400, "invalid_field", "extra")
        self.error(self.post_json("/api/admin/bans", b"[1]", token=tok), 400, "invalid_field", None)
        msg = self.error(self.post_json("/api/admin/bans", {"sha256": "a" * 64, "reason": "x" * 1000}, token=tok),
                         413, "too_large", None)
        self.assertEqual(msg, "The request body is too large. The limit is 1 KB.")
        self.assertEqual(self.call("GET", "/api/admin/bans")[2], {"bans": []})

    def test_auth_and_methods(self):
        for method, path in (("GET", "/api/admin/bans"), ("POST", "/api/admin/bans"),
                             ("DELETE", f"/api/admin/bans/{'a' * 64}")):
            self.error(self.call(method, path, token=None), 401, "unauthorized", None)
            self.error(self.call(method, path, token="wrong-token-wrong-token"), 401, "unauthorized", None)
        s, h, _ = self.call("DELETE", "/api/admin/bans")
        self.assertEqual((s, h["allow"]), (405, "GET, POST"))
        s, h, _ = self.call("GET", f"/api/admin/bans/{'a' * 64}")
        self.assertEqual((s, h["allow"]), (405, "DELETE"))
        self.error(self.call("GET", f"/api/admin/bans/{'a' * 64}/x"), 404, "not_found", None)


class ReportTests(ModerationCase):
    def report(self, ip: str = "203.0.113.7", **over: Any):
        body = {"slug": "old-game", "reason": "offensive", "details": "The title is a slur.", "website": ""}
        body.update(over)
        for k in [k for k, v in body.items() if v is ...]:
            del body[k]
        return self.post_json("/api/reports", body, ip=ip)

    def report_files(self):
        d = os.path.join(self.pending, "reports")
        return sorted(os.listdir(d)) if os.path.isdir(d) else []

    def test_happy_path_and_record_shape(self):
        s, _, data = self.report(contactEmail="  me@example.com ", details="  Line one\nline two.  ")
        self.assertEqual((s, list(data)), (201, ["id"]))
        rep_id = data["id"]
        with open(os.path.join(self.pending, "reports", rep_id + ".json"), encoding="utf-8") as f:
            rec = json.load(f)
        self.assertEqual(list(rec), ["id", "receivedAt", "slug", "reason", "details", "contactEmail"])
        self.assertEqual((rec["slug"], rec["reason"], rec["details"], rec["contactEmail"]),
                         ("old-game", "offensive", "Line one\nline two.", "me@example.com"))
        s, _, listing = self.call("GET", "/api/admin/reports")
        self.assertEqual(listing["reports"], [{"id": rep_id, "slug": "old-game", "reason": "offensive",
                                               "receivedAt": rec["receivedAt"]}])
        self.assertNotIn("me@example.com", json.dumps(listing))
        self.assertEqual(self.call("GET", f"/api/admin/reports/{rep_id}")[2], rec)
        self.assertEqual(self.call("DELETE", f"/api/admin/reports/{rep_id}")[1:][1], {"deleted": True})
        self.error(self.call("GET", f"/api/admin/reports/{rep_id}"), 404, "not_found", None)
        self.error(self.call("DELETE", f"/api/admin/reports/{rep_id}"), 404, "not_found", None)
        self.error(self.call("GET", "/api/admin/reports/ABCDEF-12345678"), 404, "not_found", None)

    def test_details_rules(self):
        s, _, data = self.report(reason="broken", details=...)
        self.assertEqual(s, 201, data)
        with open(os.path.join(self.pending, "reports", data["id"] + ".json"), encoding="utf-8") as f:
            rec = json.load(f)
        self.assertEqual(rec["details"], "")
        self.assertNotIn("contactEmail", rec)
        for reason in ("not_original", "offensive", "other"):
            for details in (..., None, "", "   ", "x" * 9):
                msg = self.error(self.report(ip="198.51.100.1", reason=reason, details=details), 400, "invalid_field", "details")
                self.assertEqual(msg, "Please describe the problem in at least 10 characters.")
        self.assertEqual(self.report(ip="198.51.100.2", details="x" * 10)[0], 201)
        self.assertEqual(self.report(ip="198.51.100.2", details="x" * 500)[0], 201)
        self.error(self.report(ip="198.51.100.3", details="x" * 501), 400, "invalid_field", "details")
        self.error(self.report(ip="198.51.100.3", details=5), 400, "invalid_field", "details")
        msg = self.error(self.report(ip="198.51.100.3", details="hidden" + chr(0x200B) + "text here"), 400,
                         "invalid_field", "details")
        self.assertEqual(msg, "Details contains invisible or unusual characters. Please retype it.")
        self.assertEqual(self.report(ip="198.51.100.4", details="The title says GRAPE and kiwi bird.")[0], 201,
                         "the word lists do not apply to reports")

    def test_field_validation(self):
        self.error(self.report(slug=...), 400, "invalid_field", "slug")
        self.error(self.report(slug=5), 400, "invalid_field", "slug")
        self.error(self.report(slug="Bad Slug"), 404, "unknown_game", "slug")
        self.error(self.report(slug="not-in-catalog"), 404, "unknown_game", "slug")
        for reason in (..., "spam", "BROKEN", 3, None):
            self.error(self.report(reason=reason), 400, "invalid_field", "reason")
        for email in ("nope", "a@b", "a b@c.d", "a@" + "b" * 116 + ".io", 7):
            self.error(self.report(contactEmail=email), 400, "invalid_field", "contactEmail")
        self.error(self.report(extra=1), 400, "invalid_field", "extra")
        self.error(self.post_json("/api/reports", b"{nope"), 400, "invalid_field", None)
        self.error(self.post_json("/api/reports", b"[]"), 400, "invalid_field", None)
        self.error(self.post_json("/api/reports", {"slug": "old-game"}, headers={"Content-Type": "text/plain"}),
                   400, "invalid_field", None)
        self.assertEqual(self.report_files(), [])

    def test_size_limit(self):
        text = json.dumps({"slug": "old-game", "reason": "broken"}).encode()
        self.assertEqual(self.post_json("/api/reports", text + b" " * (2048 - len(text)))[0], 201)
        msg = self.error(self.post_json("/api/reports", text + b" " * (2049 - len(text))), 413, "too_large", None)
        self.assertEqual(msg, "The request body is too large. The limit is 2 KB.")

    def test_honeypot(self):
        for website in ("http://spam.example", 5, True):
            s, _, data = self.report(website=website, slug="nope", reason="x")
            self.assertEqual(s, 201)
        self.assertEqual(self.report_files(), [])
        self.assertEqual(self.report(website="   ")[0], 201)
        self.assertEqual(len(self.report_files()), 1)

    def test_rate_limit_and_open_cap(self):
        for _ in range(3):
            self.error(self.report(reason="nope"), 400, "invalid_field", "reason")
        for _ in range(5):
            self.assertEqual(self.report()[0], 201)
        msg = self.error(self.report(), 429, "rate_limited", None)
        self.assertEqual(msg, "You have reached today's limit of 5 reports. Please try again tomorrow (UTC).")
        self.assertEqual(self.report(ip="198.51.100.9")[0], 201)
        self.assertTrue(all(k.startswith(("rl:", "rlr:")) and "198.51" not in k for k in self.api.rate))
        # The open-report cap: 200 waiting -> 503 queue_full.
        d = os.path.join(self.pending, "reports")
        for i in range(200 - len(self.report_files())):
            with open(os.path.join(d, f"{0x1000000 + i:x}-0000000{i % 10}.json"), "w") as f:
                f.write("{}")
        msg = self.error(self.report(ip="198.51.100.10"), 503, "queue_full", None)
        self.assertEqual(msg, "Too many reports are waiting right now. Please try again in a few days.")

    def test_admin_auth_and_methods(self):
        for method, path in (("GET", "/api/admin/reports"), ("GET", "/api/admin/reports/abcdef-12345678"),
                             ("DELETE", "/api/admin/reports/abcdef-12345678")):
            self.error(self.call(method, path, token=None), 401, "unauthorized", None)
        s, h, _ = self.call("DELETE", "/api/admin/reports")
        self.assertEqual((s, h["allow"]), (405, "GET"))
        s, h, _ = self.call("PUT", "/api/admin/reports/abcdef-12345678")
        self.assertEqual((s, h["allow"]), (405, "GET, DELETE"))
        s, h, _ = self.call("GET", "/api/reports", token=None)
        self.assertEqual((s, h["allow"]), (405, "POST"))
        self.error(self.call("GET", "/api/admin/reports/abcdef-12345678/x"), 404, "not_found", None)
