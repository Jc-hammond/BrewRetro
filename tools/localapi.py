"""The HTTP API of site/_worker.js, reimplemented for local development.

tools/serve.py hands every /api/ request to `LocalApi.handle` and writes back the `Response` it
returns. Same routes, check order, status codes and error codes as production; storage differs:

    production (site/_worker.js)        here
    KV sub:/rom:/cover:/sha: keys       <pending dir>/<id>/record.json, rom.gbc, cover.png
    KV ban:<sha256> keys                <pending dir>/bans.json
    KV rep:<id> keys                    <pending dir>/reports/<id>.json
    KV fb:<id> keys                     <pending dir>/feedback/<id>.json
    D1 database DB                      a sqlite3 file running the worker's own SQL (statsdb.py)
    secret ADMIN_TOKEN                  env BREW_RETRO_ADMIN_TOKEN (default dev-token-local-only)
    var ADMIN_HOST                      serve.py --admin-host (default: none, admin on any host)
    KV rate-limit counters              in memory, reset when the server restarts
    the moderation word lists           read from the worker's MODERATION block (moderation.py)
    publishing as a commit on GitHub    add_game.py's edit of the local site folder (no git), an update too
    removing a game as a commit         remove_game.py's edit of the local site folder (no git)
    owner emails and usage alerts       not sent
    the request estimate (D1 usage_days) not kept: the overview says it is not sampled

The sign-in cookie, its HMAC and the Origin rule are the worker's; the server is plain http on
127.0.0.1, so the cookie is never marked Secure here.
"""

import datetime
import email.message
import hashlib
import hmac
import json
import os
import re
import shutil
import sqlite3
import sys
import tempfile
import threading
import time
from dataclasses import dataclass, field
from typing import Any, Callable, Dict, List, Mapping, Optional, Set, Tuple
from urllib.parse import urlsplit

import add_game
from catalog import (
    CatalogError, catalog_path, find_index, load_games, read_catalog_text, remove_entry, rom_shas_of, slugs_of,
)
from files import atomic_write_text
from moderation import WordFilter
from rules import (
    ADMIN_TOKEN_ENV, ADMIN_TOKEN_MIN, BAN_BODY_MAX, DAILY_REQUEST_LIMIT, BAN_REASON_MAX, EMAIL_MAX, EMAIL_RE,
    FEEDBACK_AGENT_MAX, FEEDBACK_BODY_MAX, FEEDBACK_DETAILS_MAX, FEEDBACK_KINDS, FEEDBACK_OPEN_MAX, FEEDBACK_PAGE_MAX,
    FEEDBACK_PER_DAY, PUBLISH_BODY_MAX, QUEUE_MAX, REPORT_BODY_MAX, REPORT_DETAILS_MAX, REPORT_DETAILS_MIN, REPORT_REASONS, REPORTS_OPEN_MAX,
    REPORTS_PER_DAY, SESSION_BODY_MAX, SESSION_COOKIE, SESSION_LABEL, SESSION_MAX_AGE_S, SHA256_RE, SLUG_MAX,
    STATS_BODY_MAX, STATS_MAX_AGE, SUBMISSION_BODY_MAX, SUBMISSIONS_PER_DAY, client_day_hash, is_valid_id,
    is_valid_slug, is_valid_voter, iso_timestamp, new_submission_id, utc_day,
)
from statsdb import StatsStore
from submission import (
    SubmissionError, build_record, check_cover, check_meta, check_rom, check_rom_title, clean_text, js_length, js_trim,
    record_meta, summary,
)

DEFAULT_TOKEN = "dev-token-local-only"
# Where Approve & publish writes here (the worker answers "github"): add_game.py's edit of the
# served site folder, always on. The admin page words its publish button from this.
PUBLISH_TARGET = "site-folder"

ROUTE_ITEM = re.compile(r"^/api/admin/submissions/([^/]+)(/rom|/cover|/publish)?$")
ROUTE_BAN = re.compile(r"^/api/admin/bans/([^/]+)$")
ROUTE_REPORT = re.compile(r"^/api/admin/reports/([^/]+)$")
ROUTE_FEEDBACK = re.compile(r"^/api/admin/feedback/([^/]+)$")
ROUTE_GAME = re.compile(r"^/api/admin/games/([^/]+)$")
REPORT_FIELDS = ("slug", "reason", "details", "contactEmail", "website")
FEEDBACK_FIELDS = ("kinds", "details", "contactEmail", "context", "website")
CONTEXT_FIELDS = ("page", "userAgent", "viewport", "standalone")
# The page's path and query (percent-encoded, so printable ASCII), never a #hash; as the worker's.
PAGE_RE = re.compile(r"^/[\x21\x22\x24-\x7E]*\Z")
VIEWPORT_RE = re.compile(r"^[0-9]{1,5}x[0-9]{1,5}\Z")
BEARER_RE = re.compile(r"^Bearer[ ]+(\S+)\s*\Z")
SESSION_VALUE_RE = re.compile(r"^(\d{1,16})\.([0-9a-f]{64})\Z")
SAFE_METHODS = ("GET", "HEAD")
LOCAL_HOSTNAMES = ("localhost", "127.0.0.1", "::1")  # as urlsplit gives them (no IPv6 brackets)
DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}\Z")
INTERNAL_MESSAGE = "Something went wrong on our side. Please try again later."
ROM_BANNED = "This ROM was removed from the library and can't be submitted again."


class ApiError(Exception):
    """An error answer: `{"error": {"code", "message", "field"}}` with `status` and `headers`.

    `close` asks the server to drop the connection, used when the request body was not read.
    """

    def __init__(self, status: int, code: str, message: str, field: Optional[str] = None,
                 headers: Optional[Dict[str, str]] = None, close: bool = False) -> None:
        super().__init__(message)
        self.status = status
        self.code = code
        self.message = message
        self.field = field
        self.headers = headers or {}
        self.close = close


@dataclass
class Request:
    """What the API needs from an HTTP request. `read(n)` returns the next n body bytes."""

    method: str
    path: str
    headers: Mapping[str, str]
    client: str
    read: Callable[[int], bytes]


@dataclass
class Response:
    status: int
    body: bytes
    content_type: str
    headers: Dict[str, str] = field(default_factory=dict)
    close: bool = False


def json_response(status: int, obj: Any, headers: Optional[Dict[str, str]] = None) -> Response:
    return Response(status, json.dumps(obj, ensure_ascii=False).encode("utf-8"), "application/json",
                    dict(headers or {}))


def error_response(status: int, code: str, message: str, field: Optional[str] = None,
                   headers: Optional[Dict[str, str]] = None, close: bool = False) -> Response:
    res = json_response(status, {"error": {"code": code, "message": message, "field": field}}, headers)
    res.close = close
    return res


def parse_multipart(content_type: str, body: bytes) -> Dict[str, Tuple[bytes, Optional[str]]]:
    """Binary-safe multipart/form-data parser. Returns {name: (bytes, filename)}; first part wins."""
    msg = email.message.Message()
    msg["Content-Type"] = content_type
    if msg.get_content_type() != "multipart/form-data":
        raise ValueError("expected multipart/form-data")
    boundary = msg.get_param("boundary")
    if not isinstance(boundary, str) or not boundary or len(boundary) > 200:
        raise ValueError("missing multipart boundary")
    delim = b"--" + boundary.encode("latin-1")
    start = body.find(delim)
    if start < 0:
        raise ValueError("multipart boundary not found")
    pos = start + len(delim)
    parts: Dict[str, Tuple[bytes, Optional[str]]] = {}
    while True:
        if body[pos:pos + 2] == b"--":
            return parts
        if body[pos:pos + 2] != b"\r\n":
            raise ValueError("malformed multipart body")
        pos += 2
        end = body.find(b"\r\n" + delim, pos)
        if end < 0:
            raise ValueError("unterminated multipart body")
        chunk = body[pos:end]
        split = chunk.find(b"\r\n\r\n")
        if split < 0:
            raise ValueError("multipart part without headers")
        headers = email.message.Message()
        for line in chunk[:split].split(b"\r\n"):
            name, sep, value = line.decode("utf-8", "replace").partition(":")
            if sep:
                headers[name.strip()] = value.strip()
        name = headers.get_param("name", header="content-disposition")
        filename = headers.get_param("filename", header="content-disposition")
        if isinstance(name, str) and name not in parts:
            parts[name] = (chunk[split + 4:], filename if isinstance(filename, str) else None)
        pos = end + 2 + len(delim)


def session_value(token: str, expiry_ms: int) -> str:
    """A sign-in cookie value that expires at `expiry_ms`, as the worker's sessionValue."""
    sig = hmac.new(token.encode("utf-8"), f"{SESSION_LABEL}:{expiry_ms}".encode("utf-8"), hashlib.sha256)
    return f"{expiry_ms}.{sig.hexdigest()}"


def is_valid_session(value: Optional[str], token: str, now_ms: int) -> bool:
    """True for a cookie value signed with `token` that has not expired (and is not from the future)."""
    m = SESSION_VALUE_RE.match(value or "")
    if not m:
        return False
    expiry = int(m.group(1))
    if expiry <= now_ms or expiry > now_ms + SESSION_MAX_AGE_S * 1000:
        return False
    return hmac.compare_digest(session_value(token, expiry), value or "")


def read_cookie(headers: Mapping[str, str], name: str) -> Optional[str]:
    for part in (headers.get("Cookie") or "").split(";"):
        key, sep, value = part.partition("=")
        if sep and key.strip() == name:
            return value.strip()
    return None


class SubmissionStore:
    """Pending submissions on disk: one <id>/ folder each with record.json, rom.gbc, cover.png."""

    def __init__(self, pending_dir: str) -> None:
        self.pending_dir = pending_dir
        self.lock = threading.Lock()

    def _dir(self, sub_id: str) -> str:
        """The folder for an id; ids that are not well formed never become paths."""
        if not is_valid_id(sub_id):
            raise ApiError(404, "not_found", "No such submission.")
        return os.path.join(self.pending_dir, sub_id)

    def ids(self) -> List[str]:
        try:
            names = os.listdir(self.pending_dir)
        except FileNotFoundError:
            return []
        return [n for n in names
                if is_valid_id(n) and os.path.isfile(os.path.join(self.pending_dir, n, "record.json"))]

    def exists(self, sub_id: str) -> bool:
        return os.path.exists(os.path.join(self.pending_dir, sub_id))

    def record(self, sub_id: str) -> Optional[Dict[str, Any]]:
        try:
            with open(os.path.join(self._dir(sub_id), "record.json"), "r", encoding="utf-8") as f:
                data = json.load(f)
        except (OSError, ValueError):
            return None
        return data if isinstance(data, dict) else None

    def file(self, sub_id: str, name: str) -> Optional[bytes]:
        try:
            with open(os.path.join(self._dir(sub_id), name), "rb") as f:
                return f.read()
        except OSError:
            return None

    def delete(self, sub_id: str) -> bool:
        d = self._dir(sub_id)
        with self.lock:
            if not os.path.isdir(d):
                return False
            shutil.rmtree(d)
            return True

    def pending_shas(self) -> Set[str]:
        out: Set[str] = set()
        for sub_id in self.ids():
            rec = self.record(sub_id)
            rom = rec.get("rom") if rec else None
            if isinstance(rom, dict) and isinstance(rom.get("sha256"), str):
                out.add(rom["sha256"])
        return out

    def save(self, record: Dict[str, Any], rom: bytes, cover: bytes) -> None:
        """Write into a temporary folder, then rename it into place in one step."""
        os.makedirs(self.pending_dir, exist_ok=True)
        final = self._dir(record["id"])
        tmp = tempfile.mkdtemp(prefix=".tmp-", dir=self.pending_dir)
        record_bytes = (json.dumps(record, indent=2, ensure_ascii=False) + "\n").encode("utf-8")
        try:
            for name, data in (("rom.gbc", rom), ("cover.png", cover), ("record.json", record_bytes)):
                with open(os.path.join(tmp, name), "wb") as f:
                    f.write(data)
                    f.flush()
                    os.fsync(f.fileno())
            os.rename(tmp, final)
        except BaseException:
            shutil.rmtree(tmp, ignore_errors=True)
            raise


class BanStore:
    """Banned ROMs in <pending dir>/bans.json: {sha256: {"at", "reason"?}}."""

    def __init__(self, pending_dir: str) -> None:
        self.path = os.path.join(pending_dir, "bans.json")
        self.lock = threading.Lock()

    def all(self) -> Dict[str, Dict[str, Any]]:
        try:
            with open(self.path, "r", encoding="utf-8") as f:
                data = json.load(f)
        except (OSError, ValueError):
            return {}
        return data if isinstance(data, dict) else {}

    def has(self, sha: str) -> bool:
        return sha in self.all()

    def put(self, sha: str, ban: Dict[str, Any]) -> None:
        with self.lock:
            bans = self.all()
            bans[sha] = ban
            self._write(bans)

    def delete(self, sha: str) -> bool:
        with self.lock:
            bans = self.all()
            if bans.pop(sha, None) is None:
                return False
            self._write(bans)
            return True

    def _write(self, bans: Dict[str, Dict[str, Any]]) -> None:
        os.makedirs(os.path.dirname(self.path), exist_ok=True)
        atomic_write_text(self.path, json.dumps(bans, indent=2, ensure_ascii=False) + "\n")


class ItemStore:
    """A queue of JSON items (the worker's rep:<id> or fb:<id> keys) as <pending dir>/<folder>/<id>.json."""

    def __init__(self, pending_dir: str, folder: str, missing: str) -> None:
        self.dir = os.path.join(pending_dir, folder)
        self.missing = missing
        self.lock = threading.Lock()

    def _path(self, rep_id: str) -> str:
        if not is_valid_id(rep_id):
            raise ApiError(404, "not_found", self.missing)
        return os.path.join(self.dir, rep_id + ".json")

    def ids(self) -> List[str]:
        try:
            names = os.listdir(self.dir)
        except FileNotFoundError:
            return []
        return [n[:-5] for n in names if n.endswith(".json") and is_valid_id(n[:-5])]

    def get(self, rep_id: str) -> Optional[Dict[str, Any]]:
        try:
            with open(self._path(rep_id), "r", encoding="utf-8") as f:
                data = json.load(f)
        except (OSError, ValueError):
            return None
        return data if isinstance(data, dict) else None

    def save(self, report: Dict[str, Any]) -> None:
        os.makedirs(self.dir, exist_ok=True)
        atomic_write_text(self._path(report["id"]), json.dumps(report, indent=2, ensure_ascii=False) + "\n")

    def delete(self, rep_id: str) -> bool:
        path = self._path(rep_id)
        with self.lock:
            try:
                os.remove(path)
            except FileNotFoundError:
                return False
            return True


class LocalApi:
    """Routes, checks and answers for every /api/ path."""

    def __init__(self, site_dir: str, pending_dir: str, admin_token: Optional[str],
                 stats: Optional[StatsStore], words: WordFilter, admin_host: Optional[str] = None,
                 now: Callable[[], float] = time.time) -> None:
        self.site_dir = site_dir
        self.submissions = SubmissionStore(pending_dir)
        self.bans = BanStore(pending_dir)
        self.reports = ItemStore(pending_dir, "reports", "No such report.")
        self.feedback = ItemStore(pending_dir, "feedback", "No such feedback.")
        self.admin_token = admin_token or ""
        self.admin_host = admin_host.strip().lower() if admin_host and admin_host.strip() else None
        self.stats = stats
        self.words = words
        self.now = now
        # Daily counters: "rl:<day>:<client hash>" (submissions), "rlr:<day>:<client hash>" (reports),
        # "rlf:<day>:<client hash>" (feedback).
        self.rate: Dict[str, int] = {}
        self.publish_lock = threading.Lock()  # one catalog edit at a time

    def close(self) -> None:
        if self.stats is not None:
            self.stats.close()

    # --- dispatch --------------------------------------------------------------------------
    def handle(self, req: Request) -> Response:
        try:
            return self._route(req)
        except ApiError as e:
            return error_response(e.status, e.code, e.message, e.field, e.headers, e.close)
        except SubmissionError as e:
            return error_response(400, e.code, e.message, e.field)
        except sqlite3.Error as e:
            print(f"stats database error: {e}", file=sys.stderr)
            return error_response(500, "internal", INTERNAL_MESSAGE)

    def _route(self, req: Request) -> Response:
        path = req.path
        if path == "/api/stats":
            _allow(req.method, "GET")
            return self._stats_get()
        if path in ("/api/plays", "/api/likes"):
            _allow(req.method, "POST")
            return self._stats_post(req, is_like=path == "/api/likes")
        if path == "/api/submissions":
            _allow(req.method, "POST")
            return self._submit(req)
        if path == "/api/reports":
            _allow(req.method, "POST")
            return self._report(req)
        if path == "/api/feedback":
            _allow(req.method, "POST")
            return self._feedback(req)
        if path == "/api/admin/session":
            return self._session(req)
        if path == "/api/admin/overview":
            _allow(req.method, "GET")
            self._authorize(req)
            return json_response(200, self._overview())
        if path == "/api/admin/submissions":
            _allow(req.method, "GET, POST")
            self._authorize(req)
            if req.method == "POST":
                return self._submit(req, admin=True)
            return json_response(200, {"submissions": self._summaries()})
        if path == "/api/admin/bans":
            _allow(req.method, "GET, POST")
            self._authorize(req)
            return self._bans_post(req) if req.method == "POST" else self._bans_list()
        m = ROUTE_BAN.match(path)
        if m:
            _allow(req.method, "DELETE")
            self._authorize(req)
            if not SHA256_RE.match(m.group(1)) or not self.bans.delete(m.group(1)):
                raise ApiError(404, "not_found", "No such ban.")
            return json_response(200, {"deleted": True})
        if path == "/api/admin/reports":
            _allow(req.method, "GET")
            self._authorize(req)
            return json_response(200, {"reports": self._report_summaries()})
        m = ROUTE_REPORT.match(path)
        if m:
            _allow(req.method, "GET, DELETE")
            self._authorize(req)
            return self._queue_item(self.reports, req.method, m.group(1))
        if path == "/api/admin/feedback":
            _allow(req.method, "GET")
            self._authorize(req)
            return json_response(200, {"feedback": self._feedback_items()})
        m = ROUTE_FEEDBACK.match(path)
        if m:
            _allow(req.method, "GET, DELETE")
            self._authorize(req)
            return self._queue_item(self.feedback, req.method, m.group(1))
        m = ROUTE_GAME.match(path)
        if m:
            _allow(req.method, "DELETE")
            self._authorize(req)
            return self._remove_game(req, m.group(1))
        m = ROUTE_ITEM.match(path)
        if m:
            sub_id, part = m.group(1), m.group(2)
            _allow(req.method, "POST" if part == "/publish" else "GET" if part else "GET, DELETE")
            self._authorize(req)
            if not is_valid_id(sub_id):
                raise ApiError(404, "not_found", "No such submission.")
            if part == "/publish":
                return self._publish(req, sub_id)
            return self._admin_item(req.method, sub_id, part)
        raise ApiError(404, "not_found", "No such API route.")

    # --- POST /api/submissions -------------------------------------------------------------
    def _rate_key(self, client: str, prefix: str = "rl") -> str:
        day = utc_day(self.now())
        return f"{prefix}:{day}:" + client_day_hash(client, day)

    def _submit(self, req: Request, admin: bool = False) -> Response:
        """`admin` is POST /api/admin/submissions, the same upload from a signed-in admin: it skips
        the daily limit and is not counted towards it. Every other check holds."""
        # 1. Size guard from Content-Length, before reading anything.
        raw_len = req.headers.get("Content-Length")
        length = int(raw_len) if raw_len is not None and raw_len.strip().isdigit() else -1
        if length < 0 or length > SUBMISSION_BODY_MAX:
            raise ApiError(413, "too_large", "The upload is too big. The limit is 5 MiB in total.", close=True)
        body = req.read(length)

        # 2. Rate limit (counted only when a submission is stored).
        limited = ApiError(429, "rate_limited",
                           f"You can send {SUBMISSIONS_PER_DAY} games a day. Please try again tomorrow.")
        if not admin and self.rate.get(self._rate_key(req.client), 0) >= SUBMISSIONS_PER_DAY:
            raise limited

        try:
            parts = parse_multipart(req.headers.get("Content-Type") or "", body)
        except ValueError as e:
            raise ApiError(400, "invalid_field", f"Send the form as multipart/form-data ({e}).")

        # 3. Honeypot: look like success, store nothing.
        honey = parts.get("website")
        if honey is not None and (honey[1] is not None or js_trim(honey[0].decode("utf-8", "replace")) != ""):
            return json_response(201, {"id": new_submission_id()})

        # 4. Meta.
        meta_raw = parts.get("meta")
        try:
            meta_obj = json.loads(meta_raw[0].decode("utf-8")) if meta_raw else None
        except (UnicodeDecodeError, ValueError):
            meta_obj = None
        meta = check_meta(meta_obj, self.words)
        if "updates" in meta and not self._catalog_has_slug(meta["updates"]):
            raise ApiError(400, "invalid_field",
                           "That game is not in the library any more. Pick another, or send this as a new game.", "updates")

        # 5. ROM: the header, the header title's wording, the ban list. Then the cover.
        if "rom" not in parts or not parts["rom"][0]:
            raise SubmissionError("invalid_rom", "No ROM file was sent.", "rom")
        rom = parts["rom"][0]
        info = check_rom(rom)
        flags = meta["flags"] + check_rom_title(info.title, self.words)
        if self.bans.has(info.sha256):
            raise ApiError(403, "rom_banned", ROM_BANNED, "rom")
        if "cover" not in parts or not parts["cover"][0]:
            raise SubmissionError("invalid_cover", "No cover image was sent.", "cover")
        cover = parts["cover"][0]
        check_cover(cover)

        store = self.submissions
        with store.lock:
            # 6. Duplicates.
            # An unreadable catalog does not block submissions, as in the worker: the duplicate
            # check is repeated when the owner approves.
            try:
                live = rom_shas_of(load_games(read_catalog_text(self.site_dir)))
            except CatalogError as e:
                print(f"duplicate check skipped: could not read the catalog: {e}", file=sys.stderr)
                live = set()
            if info.sha256 in live or info.sha256 in store.pending_shas():
                raise ApiError(409, "duplicate",
                               "This exact ROM is already in the library or waiting for review.", "rom")
            # 7. Queue cap.
            if len(store.ids()) >= QUEUE_MAX:
                raise ApiError(503, "queue_full", "The review queue is full. Please try again in a few days.")
            # Re-check the rate limit under the lock so parallel requests cannot exceed it.
            key = self._rate_key(req.client)
            if not admin and self.rate.get(key, 0) >= SUBMISSIONS_PER_DAY:
                raise limited
            # 8. Store.
            sub_id = new_submission_id()
            while store.exists(sub_id):
                sub_id = new_submission_id()
            store.save(build_record(sub_id, iso_timestamp(self.now()), meta, info, len(cover), flags), rom, cover)
            if not admin:
                self.rate[key] = self.rate.get(key, 0) + 1
        return json_response(201, {"id": sub_id})

    # --- POST /api/reports -----------------------------------------------------------------
    def _report(self, req: Request) -> Response:
        # 1. At most 2 KB of JSON with only the known fields.
        body = _read_json_object(req, REPORT_BODY_MAX, REPORT_FIELDS)

        # 2. Rate limit (counted only when a report is stored).
        key = self._rate_key(req.client, "rlr")
        if self.rate.get(key, 0) >= REPORTS_PER_DAY:
            raise ApiError(429, "rate_limited",
                           f"You have reached today's limit of {REPORTS_PER_DAY} reports. Please try again tomorrow (UTC).")

        # 3. Honeypot: look like success, store nothing.
        if _honeypot_filled(body):
            return json_response(201, {"id": new_submission_id()})

        # 4. Fields. The word lists do not apply: a report may need to quote what it is about.
        slug = _body_slug(body)
        reason = body.get("reason")
        if not isinstance(reason, str) or reason not in REPORT_REASONS:
            raise ApiError(400, "invalid_field", "Pick a reason: broken, not_original, offensive or other.", "reason")
        details = clean_text(body, "details", "Details", 0, REPORT_DETAILS_MAX, multiline=True, visible=True) or ""
        if reason != "broken" and js_length(details) < REPORT_DETAILS_MIN:
            raise ApiError(400, "invalid_field", "Please describe the problem in at least 10 characters.", "details")
        email = _optional_email(body)
        if slug not in self._catalog_slugs():
            raise _unknown_game()

        with self.reports.lock:
            # 5. Open-report cap.
            if len(self.reports.ids()) >= REPORTS_OPEN_MAX:
                raise ApiError(503, "queue_full", "Too many reports are waiting right now. Please try again in a few days.")
            # 6. Store and count.
            rep_id = new_submission_id()
            report: Dict[str, Any] = {"id": rep_id, "receivedAt": iso_timestamp(self.now()), "slug": slug,
                                      "reason": reason, "details": details}
            if email is not None:
                report["contactEmail"] = email
            self.reports.save(report)
            self.rate[key] = self.rate.get(key, 0) + 1
        return json_response(201, {"id": rep_id})

    def _report_summaries(self) -> List[Dict[str, Any]]:
        items = []
        for rep_id in self.reports.ids():
            rep = self.reports.get(rep_id)
            if rep is not None:
                items.append({"id": rep_id, "slug": rep.get("slug"), "reason": rep.get("reason"),
                              "receivedAt": rep.get("receivedAt")})
        items.sort(key=lambda r: (str(r.get("receivedAt") or ""), r["id"]))
        return items

    def _queue_item(self, store: ItemStore, method: str, item_id: str) -> Response:
        """GET or DELETE one report or piece of feedback."""
        missing = ApiError(404, "not_found", store.missing)
        if not is_valid_id(item_id):
            raise missing
        if method == "DELETE":
            if not store.delete(item_id):
                raise missing
            return json_response(200, {"deleted": True})
        item = store.get(item_id)
        if item is None:
            raise missing
        return json_response(200, item)

    # --- POST /api/feedback ----------------------------------------------------------------
    def _feedback(self, req: Request) -> Response:
        # 1. At most 8 KB of JSON with only the known fields.
        body = _read_json_object(req, FEEDBACK_BODY_MAX, FEEDBACK_FIELDS)

        # 2. Rate limit (counted only when feedback is stored).
        key = self._rate_key(req.client, "rlf")
        if self.rate.get(key, 0) >= FEEDBACK_PER_DAY:
            raise ApiError(429, "rate_limited",
                           f"You have reached today's limit of {FEEDBACK_PER_DAY} messages. Please try again tomorrow (UTC).")

        # 3. Honeypot: look like success, store nothing.
        if _honeypot_filled(body):
            return json_response(201, {"id": new_submission_id()})

        # 4. Fields, with the text rules of reports: hidden characters, not the word lists.
        kinds = _feedback_kinds(body)
        details = clean_text(body, "details", "Details", 1, FEEDBACK_DETAILS_MAX, multiline=True, visible=True)
        email = _optional_email(body)
        context = _feedback_context(body)

        with self.feedback.lock:
            # 5. Waiting-feedback cap.
            if len(self.feedback.ids()) >= FEEDBACK_OPEN_MAX:
                raise ApiError(503, "queue_full", "Too much feedback is waiting right now. Please try again in a few days.")
            # 6. Store and count.
            item_id = new_submission_id()
            item: Dict[str, Any] = {"id": item_id, "receivedAt": iso_timestamp(self.now()), "kinds": kinds,
                                    "details": details}
            if email is not None:
                item["contactEmail"] = email
            if context is not None:
                item["context"] = context
            self.feedback.save(item)
            self.rate[key] = self.rate.get(key, 0) + 1
        return json_response(201, {"id": item_id})

    def _feedback_items(self) -> List[Dict[str, Any]]:
        """Every piece of feedback in full, oldest first, as the worker's list."""
        items = [i for i in map(self.feedback.get, self.feedback.ids()) if i is not None]
        items.sort(key=lambda i: (str(i.get("receivedAt") or ""), str(i.get("id") or "")))
        return items

    # --- /api/admin/bans ---------------------------------------------------------------------
    def _bans_list(self) -> Response:
        items = [{"sha256": sha, "at": b.get("at"), "reason": b.get("reason")}
                 for sha, b in self.bans.all().items() if isinstance(b, dict)]
        items.sort(key=lambda b: (str(b.get("at") or ""), b["sha256"]))
        return json_response(200, {"bans": items})

    def _bans_post(self, req: Request) -> Response:
        body = _read_json_object(req, BAN_BODY_MAX, ("sha256", "reason"))
        sha = body.get("sha256")
        sha = sha.strip().lower() if isinstance(sha, str) else ""
        if not SHA256_RE.match(sha):
            raise ApiError(400, "invalid_field", "sha256 must be the ROM's SHA-256: 64 hex characters.", "sha256")
        self._put_ban(sha, _ban_reason(body))
        return json_response(200, {"banned": True})

    def _put_ban(self, sha: str, reason: Optional[str]) -> None:
        """Bans a ROM by its SHA-256 (banning again overwrites); also used when a live game is removed."""
        ban: Dict[str, Any] = {"at": iso_timestamp(self.now())}
        if reason is not None:
            ban["reason"] = reason
        self.bans.put(sha, ban)

    # --- admin sign-in -----------------------------------------------------------------------
    def _token(self) -> str:
        token = self.admin_token
        if len(token) < ADMIN_TOKEN_MIN:
            raise ApiError(503, "admin_disabled",
                           f"Admin routes are off: set {ADMIN_TOKEN_ENV} to at least {ADMIN_TOKEN_MIN} characters.")
        return token

    def _on_admin_host(self, req: Request) -> bool:
        return self.admin_host is None or _hostname(req) == self.admin_host

    def _authorize(self, req: Request) -> None:
        """The Bearer token, or a valid sign-in cookie on the admin host; a cookie alone may change
        things only from the page's own origin."""
        token = self._token()
        header = req.headers.get("Authorization")
        if header is not None:
            match = BEARER_RE.match(header)
            given = match.group(1) if match else ""
            if not hmac.compare_digest(given.encode("utf-8"), token.encode("utf-8")):
                raise ApiError(401, "unauthorized", "Missing or wrong admin token.")
            return
        cookie = read_cookie(req.headers, SESSION_COOKIE) if self._on_admin_host(req) else None
        if not is_valid_session(cookie, token, int(self.now() * 1000)):
            raise ApiError(401, "unauthorized", "Missing or wrong admin token.")
        if req.method not in SAFE_METHODS:
            _require_own_origin(req)

    def _session(self, req: Request) -> Response:
        """GET: am I signed in? POST {token}: sign in. DELETE: sign out."""
        _allow(req.method, "GET, POST, DELETE")
        token = self._token()
        if not self._on_admin_host(req):
            raise ApiError(404, "not_found", "No such API route.")
        signed_in = {"signedIn": True, "publishing": True, "publishTarget": PUBLISH_TARGET}
        if req.method == "GET":
            self._authorize(req)
            return json_response(200, signed_in)
        _require_own_origin(req)
        if req.method == "DELETE":
            return json_response(200, {"signedIn": False}, {"Set-Cookie": _session_cookie(req, "", 0)})
        body = _read_json_object(req, SESSION_BODY_MAX, ("token",))
        given = body.get("token") if isinstance(body.get("token"), str) else ""
        if not hmac.compare_digest(given.encode("utf-8"), token.encode("utf-8")):
            raise ApiError(401, "unauthorized", "That is not the admin token.")
        value = session_value(token, int(self.now() * 1000) + SESSION_MAX_AGE_S * 1000)
        return json_response(200, signed_in, {"Set-Cookie": _session_cookie(req, value, SESSION_MAX_AGE_S)})

    # --- GET /api/admin/overview ------------------------------------------------------------
    def _overview(self) -> Dict[str, Any]:
        """The admin page's home, as the worker's: counts, today's request estimate, what is on."""
        pending = self._summaries()
        return {
            "pending": len(pending),
            "oldestPendingAt": pending[0]["receivedAt"] if pending else None,
            "reports": len(self.reports.ids()),
            "feedback": len(self.feedback.ids()),
            "bans": len(self.bans.all()),
            # Nothing here samples requests: serve.py answers every static file too, and the
            # free plan's limit does not apply.
            "usage": {"day": utc_day(self.now()), "estimate": None, "limit": DAILY_REQUEST_LIMIT, "sampled": False},
            "setup": {"publishing": True, "publishTarget": PUBLISH_TARGET, "email": False},
        }

    # --- /api/admin/submissions ------------------------------------------------------------

    def _summaries(self) -> List[Dict[str, Any]]:
        store = self.submissions
        items = [summary(rec) for rec in map(store.record, store.ids()) if rec is not None]
        items.sort(key=lambda s: (str(s.get("receivedAt") or ""), str(s.get("id") or "")))
        return items

    def _admin_item(self, method: str, sub_id: str, part: Optional[str]) -> Response:
        store = self.submissions
        missing = ApiError(404, "not_found", "No such submission.")
        if method == "DELETE":
            if not store.delete(sub_id):
                raise missing
            return json_response(200, {"deleted": True})
        if part is None:
            rec = store.record(sub_id)
            if rec is None:
                raise missing
            return json_response(200, rec)
        name, ctype = ("rom.gbc", "application/octet-stream") if part == "/rom" else ("cover.png", "image/png")
        data = store.file(sub_id, name)
        if data is None:
            raise missing
        return Response(200, data, ctype)

    # --- POST /api/admin/submissions/<id>/publish ------------------------------------------
    def _publish(self, req: Request, sub_id: str) -> Response:
        """The worker publishes as a commit on GitHub; here add_game.py edits the site folder,
        with the same checks, order, answers and clean-up (and no git). A record that `updates` a
        live game is published as an update of it unless the body says `asNew`."""
        body = _publish_body(req)
        store = self.submissions
        record, rom, cover = store.record(sub_id), store.file(sub_id, "rom.gbc"), store.file(sub_id, "cover.png")
        if record is None or rom is None or cover is None:
            raise ApiError(404, "not_found", "No such submission.")

        def unfit(why: str) -> ApiError:
            return ApiError(422, "invalid_submission", f"This submission can't be published: {why}")

        want = record.get("rom") if isinstance(record.get("rom"), dict) else {}
        sha = hashlib.sha256(rom).hexdigest()
        if want.get("sha256") != sha or want.get("sizeBytes") != len(rom):
            raise unfit("the stored ROM does not match its record.")
        try:
            check_rom(rom)
            check_cover(cover)
            meta = check_meta(record_meta(record))  # without the word lists, as review.py
        except SubmissionError as e:
            raise unfit(f"{e.field}: {e.message}")
        today = utc_day(self.now())
        if "updates" in meta and body.get("asNew") is not True:
            if "slug" in body:
                raise ApiError(400, "invalid_field",
                               "An update keeps the address of the game it updates; leave the URL name out.", "slug")
            if "addedAt" in body:
                raise ApiError(400, "invalid_field",
                               "An update keeps the date the game was first added; send updatedAt instead.", "addedAt")
            return self._publish_update(sub_id, meta, rom, cover, sha, body.get("updatedAt", today))
        if "updatedAt" in body:
            raise ApiError(400, "invalid_field", "updatedAt is only for an update of a live game.", "updatedAt")
        added_at = body.get("addedAt", today)
        slug = body.get("slug")
        if slug is None:
            slug = add_game.slugify(meta["title"])
        if not slug:
            raise ApiError(400, "invalid_field", "Couldn't make a URL name from this title; enter one.", "slug")

        with self.publish_lock:
            try:
                games = load_games(read_catalog_text(self.site_dir))
            except CatalogError as e:
                raise ApiError(502, "publish_failed", f"games.json is not a valid catalog: {e}")
            live = rom_shas_of(games).get(sha)
            if live is not None:  # published before; finish the clean-up
                store.delete(sub_id)
                return json_response(200, {"published": True, "slug": live, "commit": None, "alreadyPublished": True,
                                           "updated": False})
            if slug in slugs_of(games) or os.path.exists(os.path.join(self.site_dir, "games", slug)):
                raise ApiError(409, "slug_taken", f'The URL name "{slug}" is already used in the catalog; choose another.',
                               "slug")
            fields = add_game.fields_from_meta(meta, added_at, slug)
            try:
                plan = add_game.plan_game(self.site_dir, fields, rom, "rom.gbc", cover, f"submission {sub_id}")
            except (add_game.AddError, CatalogError) as e:
                raise unfit(str(e).strip())
            add_game.apply(plan, self.site_dir)
            store.delete(sub_id)
        return json_response(200, {"published": True, "slug": slug, "commit": None, "alreadyPublished": False,
                                   "updated": False})

    def _publish_update(self, sub_id: str, meta: Dict[str, Any], rom: bytes, cover: bytes, sha: str,
                        updated_at: str) -> Response:
        """The worker's publishUpdate: add_game.plan_update on the site folder (the ROM and cover
        written over the old ones, the entry replaced in place keeping its slug and addedAt)."""
        slug = meta["updates"]
        store = self.submissions
        with self.publish_lock:
            try:
                games = load_games(read_catalog_text(self.site_dir))
            except CatalogError as e:
                raise ApiError(502, "publish_failed", f"games.json is not a valid catalog: {e}")
            live = rom_shas_of(games).get(sha)
            if live is not None:  # the update landed before; finish the clean-up
                store.delete(sub_id)
                return json_response(200, {"published": True, "slug": live, "commit": None, "alreadyPublished": True,
                                           "updated": True})
            index = find_index(games, slug)
            if index is None:
                raise ApiError(404, "unknown_game", f'"{slug}" is not in the library any more, so there is nothing to '
                               "update. Publish it as a new game instead.", "updates")
            added_at = games[index].get("addedAt")
            if not _is_real_date(added_at):
                raise ApiError(502, "publish_failed", f'The catalog entry for "{slug}" has no valid addedAt; '
                               "update this game with review.py instead.")
            if updated_at < added_at:
                raise ApiError(400, "invalid_field",
                               f"updatedAt can't be before the game was first added ({added_at}).", "updatedAt")
            fields = add_game.fields_from_meta(meta, added_at, slug)
            fields.updated_at = updated_at
            try:
                plan = add_game.plan_update(self.site_dir, fields, slug, rom, cover)
            except (add_game.AddError, CatalogError) as e:
                raise ApiError(422, "invalid_submission", f"This submission can't be published: {str(e).strip()}")
            add_game.apply_update(plan, self.site_dir)
            store.delete(sub_id)
        return json_response(200, {"published": True, "slug": slug, "commit": None, "alreadyPublished": False,
                                   "updated": True})

    # --- DELETE /api/admin/games/<slug> -----------------------------------------------------
    def _remove_game(self, req: Request, slug: str) -> Response:
        """The worker removes a game as one commit on GitHub; here remove_game.py's edit of the
        site folder (the entry out of games.json as text, the game's folder deleted), with the same
        checks, order and answers (and no git). Play counts and likes are left alone, as there."""
        if not is_valid_slug(slug):
            raise _bad_slug()
        ban, reason = _remove_body(req)
        with self.publish_lock:
            try:
                text = read_catalog_text(self.site_dir)
                games = load_games(text)
            except CatalogError as e:
                raise ApiError(502, "publish_failed", f"games.json is not a valid catalog: {e}")
            index = find_index(games, slug)
            if index is None:
                raise _unknown_game()
            try:
                new_text = remove_entry(text, index)
            except CatalogError as e:
                raise ApiError(502, "publish_failed",
                               f"games.json could not be edited safely ({e}); remove this game with remove_game.py instead.")
            game_dir = os.path.join(self.site_dir, "games", slug)
            if os.path.lexists(game_dir) and not os.path.isdir(game_dir):
                raise ApiError(502, "publish_failed",
                               f"games/{slug} is not a folder; remove the game with remove_game.py instead.")
            atomic_write_text(catalog_path(self.site_dir), new_text)
            if os.path.isdir(game_dir):
                shutil.rmtree(game_dir)
        entry = games[index]
        title = entry.get("title") if isinstance(entry.get("title"), str) and entry.get("title") else slug
        # Only now that the game is gone, as the worker: ban its ROM when asked and it has a hash.
        rom = entry.get("rom") if isinstance(entry.get("rom"), dict) else {}
        sha = rom.get("sha256").lower() if isinstance(rom.get("sha256"), str) else ""
        banned = False
        if ban and SHA256_RE.match(sha):
            self._put_ban(sha, reason)
            banned = True
        return json_response(200, {"removed": True, "slug": slug, "title": title, "commit": None, "banned": banned})

    # --- /api/stats, /api/plays, /api/likes ------------------------------------------------
    def _stats_store(self) -> StatsStore:
        if self.stats is None:
            raise ApiError(503, "stats_unavailable", "Play counts and likes are not available right now.")
        return self.stats

    def _stats_get(self) -> Response:
        stats = self._stats_store()
        return json_response(200, stats.stats(), {"Cache-Control": f"public, max-age={STATS_MAX_AGE}"})

    def _stats_post(self, req: Request, is_like: bool) -> Response:
        stats = self._stats_store()
        fields = ("slug", "voter", "liked") if is_like else ("slug", "voter")
        data = _read_json_object(req, STATS_BODY_MAX, fields)
        _body_slug(data)
        if not is_valid_voter(data.get("voter")):
            raise ApiError(400, "invalid_field", "voter must be exactly 32 lowercase hex characters.", "voter")
        if is_like and not isinstance(data.get("liked"), bool):
            raise ApiError(400, "invalid_field", "liked must be true or false.", "liked")
        if data["slug"] not in self._catalog_slugs():
            raise _unknown_game()
        limited = ApiError(429, "rate_limited",
                           "Too many requests from this connection today. Please try again tomorrow (UTC).")
        if is_like:
            total = stats.like(data["slug"], data["voter"], data["liked"], req.client)
            if total is None:
                raise limited
            return json_response(200, {"liked": data["liked"], "likes": total})
        counted = stats.play(data["slug"], data["voter"], req.client)
        if counted is None:
            raise limited
        return json_response(200, {"counted": counted})


    def _catalog_has_slug(self, slug: str) -> bool:
        """Whether the live catalog lists `slug`; fails open, as the worker (publishing checks again)."""
        try:
            return slug in slugs_of(load_games(read_catalog_text(self.site_dir)))
        except CatalogError as e:
            print(f"update check skipped: could not read the catalog: {e}", file=sys.stderr)
            return True

    def _catalog_slugs(self) -> Set[str]:
        try:
            return slugs_of(load_games(read_catalog_text(self.site_dir)))
        except CatalogError as e:
            raise ApiError(500, "internal", f"Could not read the catalog: {e}")


def _hostname(req: Request) -> str:
    return (urlsplit("http://" + (req.headers.get("Host") or "")).hostname or "").lower()


def _require_own_origin(req: Request) -> None:
    """A cookie-only change must come from the page's own origin (serve.py is plain http)."""
    if req.headers.get("Origin") != "http://" + (req.headers.get("Host") or ""):
        raise ApiError(403, "bad_origin", "This request must come from the admin page itself.")


def _session_cookie(req: Request, value: str, max_age: int) -> str:
    secure = "" if _hostname(req) in LOCAL_HOSTNAMES else "; Secure"
    return f"{SESSION_COOKIE}={value}; Path=/api/admin; Max-Age={max_age}; HttpOnly{secure}; SameSite=Strict"


def _is_real_date(value: Any) -> bool:
    """A real date as YYYY-MM-DD, as the worker's isRealDate."""
    try:
        return isinstance(value, str) and DATE_RE.match(value) is not None \
            and datetime.date.fromisoformat(value).isoformat() == value
    except ValueError:
        return False


def _publish_body(req: Request) -> Dict[str, Any]:
    """The optional { slug, addedAt, updatedAt, asNew } body, shapes checked; an empty POST is the
    same as {}. Which fields fit depends on the record (LocalApi._publish), as in the worker."""
    has_body = req.headers.get("Content-Type") is not None or req.headers.get("Content-Length") not in (None, "0")
    body = _read_json_object(req, PUBLISH_BODY_MAX, ("slug", "addedAt", "updatedAt", "asNew")) if has_body else {}
    if "slug" in body and not is_valid_slug(body["slug"]):
        raise _bad_slug()
    for field in ("addedAt", "updatedAt"):
        if field in body and not _is_real_date(body[field]):
            raise ApiError(400, "invalid_field", f"{field} must be a real date as YYYY-MM-DD.", field)
    if "asNew" in body and not isinstance(body["asNew"], bool):
        raise ApiError(400, "invalid_field", "asNew must be true or false.", "asNew")
    return body


def _remove_body(req: Request) -> Tuple[bool, Optional[str]]:
    """(ban, reason) from the optional JSON body; an empty DELETE is the same as {}."""
    has_body = req.headers.get("Content-Type") is not None or req.headers.get("Content-Length") not in (None, "0")
    body = _read_json_object(req, BAN_BODY_MAX, ("ban", "reason")) if has_body else {}
    if "ban" in body and not isinstance(body["ban"], bool):
        raise ApiError(400, "invalid_field", "ban must be true or false.", "ban")
    return body.get("ban") is True, _ban_reason(body)


def _honeypot_filled(body: Dict[str, Any]) -> bool:
    """The `website` honeypot of a public form: anything but absent, null or blank text means a bot."""
    honey = body.get("website")
    return honey is not None and (not isinstance(honey, str) or js_trim(honey) != "")


def _optional_email(body: Dict[str, Any]) -> Optional[str]:
    """The optional `contactEmail` of a report or feedback; None when empty."""
    email = clean_text(body, "contactEmail", "Contact email", 0, EMAIL_MAX)
    if email is not None and not EMAIL_RE.match(email):
        raise ApiError(400, "invalid_field", "Contact email does not look like an email address.", "contactEmail")
    return email


def _feedback_kinds(body: Dict[str, Any]) -> List[str]:
    """The optional `kinds`: values from FEEDBACK_KINDS, each once, in that order ([] when absent)."""
    raw = body.get("kinds")
    if raw is None:
        return []
    # isinstance(True, str) is False, and a list of non-strings never matches, as in the worker.
    if not isinstance(raw, list) or len(raw) > len(FEEDBACK_KINDS) or \
            not all(isinstance(k, str) and k in FEEDBACK_KINDS for k in raw):
        raise ApiError(400, "invalid_field",
                       f"kinds must be a list of at most {len(FEEDBACK_KINDS)} of: {', '.join(FEEDBACK_KINDS)}.", "kinds")
    return [k for k in FEEDBACK_KINDS if k in raw]


def _feedback_context(body: Dict[str, Any]) -> Optional[Dict[str, Any]]:
    """The optional `context` { page?, userAgent?, viewport?, standalone? }; every problem is on
    the field `context`, as in the worker."""
    raw = body.get("context")
    if raw is None:
        return None

    def bad(message: str) -> ApiError:
        return ApiError(400, "invalid_field", message, "context")

    if not isinstance(raw, dict):
        raise bad("context must be an object.")
    for key in raw:
        if key not in CONTEXT_FIELDS:
            raise bad(f'Unknown field "context.{key[:40]}".')
    out: Dict[str, Any] = {}
    if "page" in raw:
        page = raw["page"]
        if not isinstance(page, str) or js_length(page) > FEEDBACK_PAGE_MAX or not PAGE_RE.match(page):
            raise bad(f"context.page must be the page's path and query (no #), at most {FEEDBACK_PAGE_MAX} characters.")
        out["page"] = page
    if "userAgent" in raw:
        try:
            agent = clean_text(raw, "userAgent", "context.userAgent", 0, FEEDBACK_AGENT_MAX, visible=True)
        except SubmissionError as e:
            raise bad(e.message)
        if agent is not None:
            out["userAgent"] = agent
    if "viewport" in raw:
        if not isinstance(raw["viewport"], str) or not VIEWPORT_RE.match(raw["viewport"]):
            raise bad("context.viewport must look like 390x844.")
        out["viewport"] = raw["viewport"]
    if "standalone" in raw:
        if not isinstance(raw["standalone"], bool):
            raise bad("context.standalone must be true or false.")
        out["standalone"] = raw["standalone"]
    return out or None


def _ban_reason(body: Dict[str, Any]) -> Optional[str]:
    """The optional `reason` of a ban: text of at most BAN_REASON_MAX characters, or None."""
    return clean_text(body, "reason", "Reason", 0, BAN_REASON_MAX)


def _bad_slug() -> ApiError:
    return ApiError(400, "invalid_field", "The URL name must be lowercase letters, digits and single hyphens, "
                    f"at most {SLUG_MAX} characters.", "slug")


def _unknown_game() -> ApiError:
    return ApiError(404, "unknown_game", "There is no game with that slug.", "slug")


def _read_json_object(req: Request, max_bytes: int, fields: Tuple[str, ...]) -> Dict[str, Any]:
    """The front half of every JSON route: at most `max_bytes` by Content-Length (the server reads
    exactly that many bytes), Content-Type application/json, a JSON object with only `fields`."""
    too_large = ApiError(413, "too_large", f"The request body is too large. The limit is {max_bytes // 1024} KB.",
                         close=True)
    raw_len = req.headers.get("Content-Length")
    if raw_len is None:
        if req.headers.get("Transfer-Encoding"):
            raise too_large
        length = 0
    else:
        length = int(raw_len.strip()) if raw_len.strip().isdigit() else -1
    if length < 0 or length > max_bytes:
        raise too_large
    body = req.read(length)
    ctype = (req.headers.get("Content-Type") or "").split(";")[0].strip().lower()
    if ctype != "application/json":
        raise ApiError(400, "invalid_field", "Send the body as JSON with Content-Type: application/json.")
    try:
        data = json.loads(body.decode("utf-8"), parse_constant=_reject_constant)
    except (UnicodeDecodeError, ValueError):
        raise ApiError(400, "invalid_field", "The request body is not valid JSON.")
    if not isinstance(data, dict):
        raise ApiError(400, "invalid_field", "The request body must be a JSON object.")
    for key in data:
        if key not in fields:
            raise ApiError(400, "invalid_field", f'Unknown field "{key[:40]}".', key[:40])
    return data


def _body_slug(data: Dict[str, Any]) -> str:
    if "slug" not in data:
        raise ApiError(400, "invalid_field", "slug is required.", "slug")
    if not isinstance(data["slug"], str):
        raise ApiError(400, "invalid_field", "slug must be text.", "slug")
    if not is_valid_slug(data["slug"]):
        raise _unknown_game()
    return data["slug"]


def _allow(method: str, allowed: str) -> None:
    if method not in [a.strip() for a in allowed.split(",")]:
        raise ApiError(405, "method_not_allowed", f"Use {allowed} here.", headers={"Allow": allowed})


def _reject_constant(name: str) -> Any:
    """json.loads hook: NaN and Infinity are not JSON."""
    raise ValueError(name)
