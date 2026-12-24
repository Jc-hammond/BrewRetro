"""The local API server on an ephemeral port, with temporary site and pending folders."""

import http.client
import json
import os
import threading
import uuid
from typing import Any, Dict, List, Optional, Tuple

from helpers import TempDirTestCase, make_entry, make_png, make_rom, write_site

import serve
from rules import is_valid_id

TOKEN = "test-admin-token-0123456789"


def start_server(case, server):
    # shutdown() waits for serve_forever's next poll. Keep that wait short per test.
    threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.005}, daemon=True).start()
    case.addCleanup(server.server_close)
    case.addCleanup(server.shutdown)


class QuietHandler(serve.PreviewHandler):
    def log_message(self, *args: Any) -> None:
        pass


def multipart(parts: List[Tuple[str, bytes, Optional[str]]], boundary: Optional[str] = None) -> Tuple[str, bytes]:
    """Build a multipart/form-data body by hand: [(name, data, filename or None)]."""
    boundary = boundary or "----chub" + uuid.uuid4().hex
    out = bytearray()
    for name, data, filename in parts:
        out += f"--{boundary}\r\n".encode()
        disp = f'form-data; name="{name}"' + (f'; filename="{filename}"' if filename else "")
        out += f"Content-Disposition: {disp}\r\n".encode()
        if filename:
            out += b"Content-Type: application/octet-stream\r\n"
        out += b"\r\n" + data + b"\r\n"
    out += f"--{boundary}--\r\n".encode()
    return f"multipart/form-data; boundary={boundary}", bytes(out)


def good_meta(**overrides: Any) -> Dict[str, Any]:
    """Upload-form fields that pass every rule, with any field overridden."""
    meta: Dict[str, Any] = {
        "title": "Star Hopper",
        "description": "Hop between asteroids.\nCollect every star.",
        "creatorName": "Ada Example",
        "creatorUrl": "https://example.com/ada",
        "tags": ["arcade", "platformer"],
        "sourceUrl": "",
        "license": "MIT",
        "concept": "",
        "verifiedOnChromatic": False,
        "contactEmail": "ada@example.com",
        "confirmOriginal": True,
    }
    meta.update(overrides)
    return meta


class ApiServerCase(TempDirTestCase):
    """Starts serve.py on a free port with one catalog game ("old-game", ROM `live_rom`).

    `self.api` is the server's LocalApi; `self.pending` its pending folder. Subclasses set
    `token` (admin token, None for unset), `stats_db` ("" to run without stats) and `admin_host`.
    """

    token: Optional[str] = TOKEN
    stats_db: Optional[str] = None
    admin_host: Optional[str] = None

    def setUp(self) -> None:
        super().setUp()
        self.site = self.path("site")
        self.pending = self.path("pending")
        self.live_rom = make_rom(seed=9)
        write_site(self.site, [(make_entry("old-game", self.live_rom), self.live_rom, make_png())])
        self.server, self.api = serve.make_server(self.site, 0, self.pending, self.token, QuietHandler,
                                                  stats_db=self.stats_db, admin_host=self.admin_host)
        self.addCleanup(self.api.close)
        start_server(self, self.server)
        self.port = self.server.server_address[1]
        self.base = f"http://127.0.0.1:{self.port}"

    def raw(self, method: str, path: str, body: Optional[bytes] = None,
            headers: Optional[Dict[str, str]] = None) -> Tuple[int, Dict[str, str], bytes]:
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=10)
        try:
            conn.request(method, path, body=body, headers=headers or {})
            r = conn.getresponse()
            return r.status, {k.lower(): v for k, v in r.getheaders()}, r.read()
        finally:
            conn.close()

    def call(self, method: str, path: str, token: Optional[str] = TOKEN,
             **kw: Any) -> Tuple[int, Dict[str, str], Any]:
        """Like raw(), with an admin token header and the body decoded when it is JSON."""
        headers = dict(kw.pop("headers", {}) or {})
        if token is not None:
            headers["Authorization"] = f"Bearer {token}"
        status, h, body = self.raw(method, path, headers=headers, **kw)
        data: Any = body
        if h.get("content-type", "").startswith("application/json"):
            data = json.loads(body.decode("utf-8"))
        return status, h, data

    def submit(self, meta: Any = None, rom: Optional[bytes] = None, cover: Optional[bytes] = None,
               website: str = "", ip: str = "203.0.113.7", extra: Optional[List[Tuple[str, bytes, Optional[str]]]] = None,
               omit: Tuple[str, ...] = (), admin: bool = False) -> Tuple[int, Dict[str, str], Any]:
        """POST /api/submissions (or, for `admin`, /api/admin/submissions with the token); meta may
        be a dict or raw bytes."""
        meta_bytes = meta if isinstance(meta, bytes) else json.dumps(good_meta() if meta is None else meta).encode()
        parts = [
            ("meta", meta_bytes, None),
            ("website", website.encode(), None),
            ("rom", make_rom(seed=500) if rom is None else rom, "game.gbc"),
            ("cover", make_png() if cover is None else cover, "cover.png"),
        ] + (extra or [])
        parts = [p for p in parts if p[0] not in omit]
        ctype, body = multipart(parts)
        return self.call("POST", "/api/admin/submissions" if admin else "/api/submissions",
                         token=TOKEN if admin else None, body=body,
                         headers={"Content-Type": ctype, "CF-Connecting-IP": ip})

    def pending_ids(self) -> List[str]:
        if not os.path.isdir(self.pending):
            return []
        return sorted(n for n in os.listdir(self.pending) if is_valid_id(n))  # not bans.json, reports/
