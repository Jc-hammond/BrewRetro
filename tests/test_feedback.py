"""POST /api/feedback and /api/admin/feedback on the local API. Statuses, codes, record shapes and
the order of checks must match site/_worker.js (and its tests in tests/worker/feedback.test.js)."""

import json
import os
from typing import Any

from test_moderation_api import ModerationCase

UA = ("Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) "
      "Version/18.1 Mobile/15E148 Safari/604.1")
DETAILS = "The search box loses focus after one letter."


class FeedbackTests(ModerationCase):
    def feedback(self, ip: str = "203.0.113.7", **over: Any):
        body = {"kinds": ["bug"], "details": DETAILS, "website": ""}
        body.update(over)
        for k in [k for k, v in body.items() if v is ...]:
            del body[k]
        return self.post_json("/api/feedback", body, ip=ip)

    def files(self):
        d = os.path.join(self.pending, "feedback")
        return sorted(os.listdir(d)) if os.path.isdir(d) else []

    def stored(self, item_id: str):
        with open(os.path.join(self.pending, "feedback", item_id + ".json"), encoding="utf-8") as f:
            return json.load(f)

    def test_happy_path_record_list_item_delete(self):
        context = {"page": "/game.html?g=star-hopper", "userAgent": UA, "viewport": "390x844", "standalone": True}
        s, _, data = self.feedback(kinds=["other", "bug", "bug"], details="  Line one\nline two.  ",
                                   contactEmail="  me@example.com ", context=context)
        self.assertEqual((s, list(data)), (201, ["id"]))
        item_id = data["id"]
        rec = self.stored(item_id)
        self.assertEqual(list(rec), ["id", "receivedAt", "kinds", "details", "contactEmail", "context"])
        self.assertEqual((rec["kinds"], rec["details"], rec["contactEmail"], rec["context"]),
                         (["bug", "other"], "Line one\nline two.", "me@example.com", context))
        self.assertTrue(all(k.startswith("rlf:") and "203.0" not in k for k in self.api.rate))
        s, _, listing = self.call("GET", "/api/admin/feedback")
        self.assertEqual((s, listing), (200, {"feedback": [rec]}))
        self.assertEqual(self.call("GET", f"/api/admin/feedback/{item_id}")[2], rec)
        self.assertEqual(self.call("DELETE", f"/api/admin/feedback/{item_id}")[2], {"deleted": True})
        self.error(self.call("GET", f"/api/admin/feedback/{item_id}"), 404, "not_found", None)
        self.error(self.call("DELETE", f"/api/admin/feedback/{item_id}"), 404, "not_found", None)
        self.error(self.call("GET", "/api/admin/feedback/ABCDEF-12345678"), 404, "not_found", None)
        self.assertEqual(self.call("GET", "/api/admin/feedback")[2], {"feedback": []})

    def test_list_is_oldest_first(self):
        ids = []
        for i in range(3):
            self.api.now = lambda i=i: 1_800_000_000 + i
            ids.append(self.feedback(ip=f"10.0.0.{i}", details=f"Number {i}")[2]["id"])
        self.assertEqual([x["id"] for x in self.call("GET", "/api/admin/feedback")[2]["feedback"]], ids)

    def test_kinds_and_optional_fields(self):
        for i, kinds in enumerate((..., None, [])):
            s, _, data = self.feedback(ip=f"10.0.1.{i}", kinds=kinds)
            self.assertEqual(s, 201, data)
            rec = self.stored(data["id"])
            self.assertEqual(list(rec), ["id", "receivedAt", "kinds", "details"])
            self.assertEqual(rec["kinds"], [])
        s, _, data = self.feedback(ip="10.0.1.9", kinds=["game", "feature", "other", "bug"], contactEmail="")
        self.assertEqual(self.stored(data["id"])["kinds"], ["bug", "feature", "game", "other"])
        self.assertNotIn("contactEmail", self.stored(data["id"]))
        for kinds in ("bug", ["Bug"], ["spam"], [1], [True], ["bug"] * 5, {"0": "bug"}, True):
            self.error(self.feedback(ip="10.0.1.10", kinds=kinds), 400, "invalid_field", "kinds")

    def test_details_rules(self):
        for details in (..., None, "", "   \n ", 5):
            self.error(self.feedback(details=details), 400, "invalid_field", "details")
        self.assertEqual(self.feedback(details="x")[0], 201)
        # 2,000 characters of three-byte text fit, sent as the browser sends it (UTF-8, not \u escapes).
        raw = json.dumps({"details": "あ" * 2000, "website": ""}, ensure_ascii=False).encode("utf-8")
        self.assertEqual(self.post_json("/api/feedback", raw)[0], 201)
        self.error(self.feedback(ip="10.0.2.1", details="x" * 2001), 400, "invalid_field", "details")
        self.error(self.feedback(ip="10.0.2.1", details="tab\there is bad"), 400, "invalid_field", "details")
        msg = self.error(self.feedback(ip="10.0.2.1", details="hidden" + chr(0x200B) + "text"), 400,
                         "invalid_field", "details")
        self.assertEqual(msg, "Details contains invisible or unusual characters. Please retype it.")
        self.assertEqual(self.feedback(ip="10.0.2.2", details="A game here says GRAPE and kiwi bird.")[0], 201,
                         "the word lists do not apply to feedback")

    def test_email_rules(self):
        for email in ("nope", "a@b", "a b@c.d", "a@" + "b" * 116 + ".io", 7):
            self.error(self.feedback(contactEmail=email), 400, "invalid_field", "contactEmail")

    def test_context_rules(self):
        good = [({"page": "/", "viewport": "1280x800"}, {"page": "/", "viewport": "1280x800"}),
                ({"page": "/index.html?q=star%20hop&tag=arcade", "standalone": False},
                 {"page": "/index.html?q=star%20hop&tag=arcade", "standalone": False}),
                ({"userAgent": f"  {UA}  "}, {"userAgent": UA}),
                ({"page": "/" + "a" * 299}, {"page": "/" + "a" * 299})]
        for i, (context, expected) in enumerate(good):
            s, _, data = self.feedback(ip=f"10.0.3.{i}", context=context)
            self.assertEqual(s, 201, (context, data))
            self.assertEqual(self.stored(data["id"])["context"], expected)
        s, _, data = self.feedback(ip="10.0.3.9", context={"userAgent": ""})
        self.assertNotIn("context", self.stored(data["id"]), "an empty context is left out")
        bad = [[], "page", 5, {"extra": 1}, {"page": "index.html"}, {"page": "/a#b"}, {"page": "/a b"}, {"page": "/é"},
               {"page": "/" + "a" * 300}, {"page": 5}, {"page": None}, {"userAgent": 5}, {"userAgent": "x" * 401},
               {"userAgent": "a\nb"}, {"userAgent": "a" + chr(0x200B) + "b"}, {"viewport": "390 x 844"},
               {"viewport": 390}, {"viewport": "123456x1"}, {"standalone": "yes"}, {"standalone": None}]
        for context in bad:
            with self.subTest(context=context):
                self.error(self.feedback(ip="10.0.3.10", context=context), 400, "invalid_field", "context")

    def test_body_rules_and_size_limit(self):
        self.error(self.feedback(slug="g0"), 400, "invalid_field", "slug")
        self.error(self.post_json("/api/feedback", b"{nope"), 400, "invalid_field", None)
        self.error(self.post_json("/api/feedback", b"[]"), 400, "invalid_field", None)
        self.error(self.post_json("/api/feedback", {"details": "x"}, headers={"Content-Type": "text/plain"}),
                   400, "invalid_field", None)
        self.assertEqual(self.files(), [])
        text = json.dumps({"details": "x"}).encode()
        self.assertEqual(self.post_json("/api/feedback", text + b" " * (8192 - len(text)))[0], 201)
        msg = self.error(self.post_json("/api/feedback", text + b" " * (8193 - len(text))), 413, "too_large", None)
        self.assertEqual(msg, "The request body is too large. The limit is 8 KB.")

    def test_honeypot(self):
        for website in ("http://spam.example", 5, True):
            self.assertEqual(self.feedback(website=website, details="")[0], 201)
        self.assertEqual(self.files(), [])
        self.assertEqual(self.feedback(website="   ")[0], 201)
        self.assertEqual(len(self.files()), 1)

    def test_rate_limit_and_cap(self):
        for _ in range(3):
            self.error(self.feedback(details=""), 400, "invalid_field", "details")
        for _ in range(5):
            self.assertEqual(self.feedback()[0], 201)
        msg = self.error(self.feedback(), 429, "rate_limited", None)
        self.assertEqual(msg, "You have reached today's limit of 5 messages. Please try again tomorrow (UTC).")
        self.assertEqual(self.feedback(ip="198.51.100.9")[0], 201)
        d = os.path.join(self.pending, "feedback")
        for i in range(100 - len(self.files())):
            with open(os.path.join(d, f"{0x1000000 + i:x}-0000000{i % 10}.json"), "w") as f:
                f.write("{}")
        msg = self.error(self.feedback(ip="198.51.100.10"), 503, "queue_full", None)
        self.assertEqual(msg, "Too much feedback is waiting right now. Please try again in a few days.")

    def test_admin_auth_and_methods(self):
        for method, path in (("GET", "/api/admin/feedback"), ("GET", "/api/admin/feedback/abcdef-12345678"),
                             ("DELETE", "/api/admin/feedback/abcdef-12345678")):
            self.error(self.call(method, path, token=None), 401, "unauthorized", None)
        s, h, _ = self.call("DELETE", "/api/admin/feedback")
        self.assertEqual((s, h["allow"]), (405, "GET"))
        s, h, _ = self.call("PUT", "/api/admin/feedback/abcdef-12345678")
        self.assertEqual((s, h["allow"]), (405, "GET, DELETE"))
        s, h, _ = self.call("GET", "/api/feedback", token=None)
        self.assertEqual((s, h["allow"]), (405, "POST"))
        self.error(self.call("GET", "/api/admin/feedback/abcdef-12345678/x"), 404, "not_found", None)

    def test_limits_match_the_worker(self):
        import rules
        with open(os.path.join(os.path.dirname(rules.__file__), "..", "site", "_worker.js"), encoding="utf-8") as f:
            worker = f.read()
        for name in ("FEEDBACK_BODY_MAX", "FEEDBACK_DETAILS_MAX", "FEEDBACK_PAGE_MAX", "FEEDBACK_AGENT_MAX",
                     "FEEDBACK_PER_DAY", "FEEDBACK_OPEN_MAX"):
            self.assertIn(f"const {name} = {getattr(rules, name)};", worker)
        kinds = ", ".join(f"'{k}'" for k in rules.FEEDBACK_KINDS)
        self.assertIn(f"const FEEDBACK_KINDS = Object.freeze([{kinds}]);", worker)
        with open(os.path.join(os.path.dirname(rules.__file__), "..", "site", "assets", "js", "contract.js"),
                  encoding="utf-8") as f:
            contract = f.read()
        self.assertIn(f"export const FEEDBACK_KINDS = [{kinds}];", contract)
        for name in ("FEEDBACK_DETAILS_MAX", "FEEDBACK_PAGE_MAX", "FEEDBACK_AGENT_MAX"):
            self.assertIn(f"export const {name} = {getattr(rules, name)};", contract)
