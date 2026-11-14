"""The admin page's sign-in on the local API: the brew_admin cookie, its expiry and signature, the
Origin rule and the admin host. Statuses, codes and the cookie format must match site/_worker.js
(tests/worker/session.test.js), which checks the same session vector from tests/admin-cases.json."""

import calendar
import json
import os
import re
from typing import Any, Dict, Optional, Tuple

from apihelpers import TOKEN, ApiServerCase
from helpers import ROOT

import localapi
from rules import SESSION_MAX_AGE_S

T0 = calendar.timegm((2026, 11, 13, 22, 10, 0)) + 0.0  # 2026-11-13T22:10:00Z


class SessionCase(ApiServerCase):
    def setUp(self):
        super().setUp()
        self.t = T0
        self.api.now = lambda: self.t
        self.host = f"127.0.0.1:{self.port}"

    def req(self, method: str, path: str, cookie: Optional[str] = None, origin: Any = "own",
            host: Optional[str] = None, body: Any = None, **kw: Any) -> Tuple[int, Dict[str, str], Any]:
        host = host or self.host
        headers = {"Host": host}
        if cookie is not None:
            headers["Cookie"] = f"brew_admin={cookie}"
        if origin == "own":
            headers["Origin"] = f"http://{host}"
        elif origin is not None:
            headers["Origin"] = origin
        raw = None
        if body is not None:
            raw = json.dumps(body).encode()
            headers["Content-Type"] = "application/json"
        headers.update(kw.pop("headers", {}))
        return self.call(method, path, token=kw.pop("token", None), body=raw, headers=headers, **kw)

    def sign_in(self, token: str = TOKEN, **kw: Any) -> Tuple[int, Dict[str, str], Any]:
        return self.req("POST", "/api/admin/session", body={"token": token}, **kw)

    def cookie_of(self, headers: Dict[str, str]) -> str:
        m = re.match(r"^brew_admin=([^;]*);", headers["set-cookie"])
        assert m, headers["set-cookie"]
        return m.group(1)

    def signed_in_cookie(self) -> str:
        status, h, data = self.sign_in()
        self.assertEqual(status, 200, data)
        return self.cookie_of(h)


class SignInTests(SessionCase):
    def test_sign_in_sets_a_signed_http_only_strict_cookie(self):
        status, h, data = self.sign_in()
        self.assertEqual(status, 200, data)
        self.assertEqual(data, {"signedIn": True, "publishing": True, "publishTarget": "site-folder"})
        expiry = int(T0 * 1000) + SESSION_MAX_AGE_S * 1000
        value = localapi.session_value(TOKEN, expiry)
        self.assertEqual(h["set-cookie"],
                         f"brew_admin={value}; Path=/api/admin; Max-Age=604800; HttpOnly; SameSite=Strict")
        self.assertNotIn("Secure", h["set-cookie"], "plain-http localhost only")
        self.assertNotIn(TOKEN, json.dumps(data) + h["set-cookie"])
        self.assertEqual(h["cache-control"], "no-store")

    def test_cookie_is_secure_off_localhost(self):
        status, h, _ = self.sign_in(host="admin.example.test")
        self.assertEqual(status, 200)
        self.assertIn("; Secure;", h["set-cookie"])

    def test_wrong_token_is_401_with_a_fixed_message_that_never_echoes_it(self):
        for token in ("wrong-token-wrong-token", "", TOKEN + "x", TOKEN[:-1]):
            status, h, data = self.sign_in(token=token)
            self.assertEqual((status, data["error"]["code"]), (401, "unauthorized"))
            self.assertEqual(data["error"]["message"], "That is not the admin token.")
            self.assertNotIn("set-cookie", h)
            if token:
                self.assertNotIn(token, json.dumps(data))
        status, _, data = self.req("POST", "/api/admin/session", body={"token": 12345})
        self.assertEqual(status, 401)
        status, _, data = self.req("POST", "/api/admin/session", body={"token": TOKEN, "user": "x"})
        self.assertEqual((status, data["error"]["field"]), (400, "user"))

    def test_sign_in_and_out_need_the_page_origin(self):
        for origin in (None, "https://evil.example", f"http://{self.host}.evil.example", "null"):
            status, h, data = self.sign_in(origin=origin)
            self.assertEqual((status, data["error"]["code"]), (403, "bad_origin"), origin)
            self.assertNotIn("set-cookie", h)
            status, _, data = self.req("DELETE", "/api/admin/session", origin=origin)
            self.assertEqual(status, 403)

    def test_get_session_and_sign_out(self):
        status, _, data = self.req("GET", "/api/admin/session", origin=None)
        self.assertEqual((status, data["error"]["code"]), (401, "unauthorized"))
        cookie = self.signed_in_cookie()
        status, _, data = self.req("GET", "/api/admin/session", cookie=cookie, origin=None)
        self.assertEqual((status, data), (200, {"signedIn": True, "publishing": True, "publishTarget": "site-folder"}))
        status, _, data = self.req("GET", "/api/admin/session", token=TOKEN, origin=None)
        self.assertEqual(status, 200, "the Bearer token works too")
        status, h, data = self.req("DELETE", "/api/admin/session", cookie=cookie)
        self.assertEqual((status, data), (200, {"signedIn": False}))
        self.assertEqual(h["set-cookie"], "brew_admin=; Path=/api/admin; Max-Age=0; HttpOnly; SameSite=Strict")

    def test_session_route_methods_and_disabled_admin(self):
        status, h, data = self.req("PUT", "/api/admin/session")
        self.assertEqual((status, h.get("allow")), (405, "GET, POST, DELETE"))
        self.assertEqual(self.req("GET", "/api/admin/session/x")[0], 404)
        self.api.admin_token = "short"
        status, _, data = self.sign_in(token="short")
        self.assertEqual((status, data["error"]["code"]), (503, "admin_disabled"))


class CookieAuthTests(SessionCase):
    def test_the_cookie_opens_every_admin_route(self):
        cookie = self.signed_in_cookie()
        for path in ("/api/admin/submissions", "/api/admin/bans", "/api/admin/reports"):
            status, _, data = self.req("GET", path, cookie=cookie, origin=None)
            self.assertEqual(status, 200, (path, data))
        status, _, data = self.req("POST", "/api/admin/bans", cookie=cookie, body={"sha256": "a" * 64})
        self.assertEqual((status, data), (200, {"banned": True}))
        status, _, data = self.req("DELETE", f"/api/admin/bans/{'a' * 64}", cookie=cookie)
        self.assertEqual((status, data), (200, {"deleted": True}))

    def test_changes_with_only_the_cookie_need_the_page_origin(self):
        cookie = self.signed_in_cookie()
        for origin in (None, "https://evil.example", "null"):
            status, _, data = self.req("POST", "/api/admin/bans", cookie=cookie, origin=origin, body={"sha256": "b" * 64})
            self.assertEqual((status, data["error"]["code"]), (403, "bad_origin"), origin)
            status, _, data = self.req("DELETE", "/api/admin/submissions/abcdef-12345678", cookie=cookie, origin=origin)
            self.assertEqual(status, 403)
        self.assertEqual(self.api.bans.all(), {})
        status, _, _ = self.req("POST", "/api/admin/bans", token=TOKEN, origin=None, body={"sha256": "b" * 64})
        self.assertEqual(status, 200, "the Bearer token needs no Origin, as review.py sends none")

    def test_expired_tampered_future_and_malformed_cookies_are_refused(self):
        cookie = self.signed_in_cookie()
        expiry, sig = cookie.split(".")
        later = int(expiry) + 1000
        bad = [
            "", "x", f"{expiry}.{sig[:-1]}", f"{expiry}.{sig.upper()}", f"{later}.{sig}",
            f"{expiry}.{'0' * 64}", f" {cookie}x", localapi.session_value("another-token-0123456789", int(expiry)),
            localapi.session_value(TOKEN, int(T0 * 1000) + SESSION_MAX_AGE_S * 1000 + 60000),  # too far ahead
            localapi.session_value(TOKEN, int(T0 * 1000)),  # expires now
        ]
        for value in bad:
            status, _, data = self.req("GET", "/api/admin/submissions", cookie=value, origin=None)
            self.assertEqual((status, data["error"]["code"]), (401, "unauthorized"), value)
        self.t = T0 + SESSION_MAX_AGE_S - 1
        self.assertEqual(self.req("GET", "/api/admin/submissions", cookie=cookie, origin=None)[0], 200)
        self.t = T0 + SESSION_MAX_AGE_S
        self.assertEqual(self.req("GET", "/api/admin/submissions", cookie=cookie, origin=None)[0], 401, "expired")

    def test_rotating_the_token_signs_everyone_out(self):
        cookie = self.signed_in_cookie()
        self.api.admin_token = "a-brand-new-admin-token-0001"
        self.assertEqual(self.req("GET", "/api/admin/submissions", cookie=cookie, origin=None)[0], 401)

    def test_a_wrong_bearer_header_is_not_rescued_by_a_good_cookie(self):
        cookie = self.signed_in_cookie()
        status, _, _ = self.req("GET", "/api/admin/submissions", cookie=cookie, origin=None,
                                headers={"Authorization": "Bearer wrong-token-wrong-token"})
        self.assertEqual(status, 401)

    def test_the_session_vector_shared_with_the_worker(self):
        with open(os.path.join(ROOT, "tests", "admin-cases.json"), encoding="utf-8") as f:
            vector = json.load(f)["session"]
        self.api.admin_token = vector["token"]
        self.t = vector["expiryMs"] / 1000 - 60
        status, _, _ = self.req("GET", "/api/admin/submissions", cookie=vector["value"], origin=None)
        self.assertEqual(status, 200)


class AdminHostTests(SessionCase):
    admin_host = "admin.example.test"

    def test_sign_in_only_on_the_admin_host(self):
        status, _, data = self.sign_in()  # 127.0.0.1
        self.assertEqual((status, data["error"]["code"]), (404, "not_found"))
        self.assertEqual(self.req("GET", "/api/admin/session", token=TOKEN, origin=None)[0], 404)
        status, h, _ = self.sign_in(host="ADMIN.example.test")
        self.assertEqual(status, 200)

    def test_the_cookie_is_ignored_elsewhere_and_the_bearer_token_works_anywhere(self):
        status, h, _ = self.sign_in(host=self.admin_host)
        cookie = self.cookie_of(h)
        self.assertEqual(self.req("GET", "/api/admin/submissions", cookie=cookie, host=self.admin_host, origin=None)[0], 200)
        self.assertEqual(self.req("GET", "/api/admin/submissions", cookie=cookie, origin=None)[0], 401)
        self.assertEqual(self.req("GET", "/api/admin/submissions", token=TOKEN, origin=None)[0], 200)

    def test_the_admin_page_is_served_only_on_the_admin_host(self):
        os.makedirs(os.path.join(self.site, "admin"))
        with open(os.path.join(self.site, "admin", "index.html"), "w") as f:
            f.write("<!doctype html><title>admin</title>")
        for path in ("/admin/", "/admin/index.html", "/admin"):
            self.assertEqual(self.raw("GET", path)[0], 404, path)
        status, _, body = self.raw("GET", "/admin/", headers={"Host": self.admin_host})
        self.assertEqual((status, body), (200, b"<!doctype html><title>admin</title>"))
        self.assertEqual(self.raw("GET", "/games.json")[0], 200, "the rest of the site is everywhere")

    def test_cloudflare_files_are_never_served(self):
        for name in ("_worker.js", "_routes.json", "_headers"):
            with open(os.path.join(self.site, name), "w") as f:
                f.write("x")
            self.assertEqual(self.raw("GET", "/" + name)[0], 404, name)
