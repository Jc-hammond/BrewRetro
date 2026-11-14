"""The HTTP API of site/_worker.js, reimplemented for local development.

tools/serve.py hands every /api/ request to `LocalApi.handle` and writes back the `Response` it
returns. Same routes, check order, status codes and error codes as production; storage differs:

    production (site/_worker.js)        here
    KV namespace SUBMISSIONS            <pending dir>/<id>/record.json, rom.gbc, cover.png
    D1 database DB                      a sqlite3 file running the worker's own SQL (statsdb.py)
    secret ADMIN_TOKEN                  env CHROMATIC_HUB_ADMIN_TOKEN (default dev-token-local-only)
    KV rate-limit counters              in memory, reset when the server restarts
"""

import email.message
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

from catalog import CatalogError, load_games, read_catalog_text, rom_shas_of, slugs_of
from rules import (
    ADMIN_TOKEN_ENV, ADMIN_TOKEN_MIN, QUEUE_MAX, STATS_BODY_MAX, STATS_MAX_AGE, SUBMISSION_BODY_MAX,
    SUBMISSIONS_PER_DAY, client_day_hash, is_valid_id, is_valid_slug, is_valid_voter, iso_timestamp,
    new_submission_id, utc_day,
)
from statsdb import StatsStore
from submission import SubmissionError, build_record, check_cover, check_meta, check_rom, summary

DEFAULT_TOKEN = "dev-token-local-only"

ROUTE_ITEM = re.compile(r"^/api/admin/submissions/([^/]+)(/rom|/cover)?$")
INTERNAL_MESSAGE = "Something went wrong on our side. Please try again later."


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


class LocalApi:
    """Routes, checks and answers for every /api/ path."""

    def __init__(self, site_dir: str, pending_dir: str, admin_token: Optional[str],
                 stats: Optional[StatsStore]) -> None:
        self.site_dir = site_dir
        self.submissions = SubmissionStore(pending_dir)
        self.admin_token = admin_token or ""
        self.stats = stats
        self.rate: Dict[str, int] = {}  # "rl:<day>:<client hash>" -> accepted submissions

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
        if path == "/api/admin/submissions":
            _allow(req.method, "GET")
            self._authorize(req)
            return json_response(200, {"submissions": self._summaries()})
        m = ROUTE_ITEM.match(path)
        if m:
            sub_id, part = m.group(1), m.group(2)
            _allow(req.method, "GET" if part else "GET, DELETE")
            self._authorize(req)
            if not is_valid_id(sub_id):
                raise ApiError(404, "not_found", "No such submission.")
            return self._admin_item(req.method, sub_id, part)
        raise ApiError(404, "not_found", "No such API route.")

    # --- POST /api/submissions -------------------------------------------------------------
    def _rate_key(self, client: str) -> str:
        day = utc_day(time.time())
        return f"rl:{day}:" + client_day_hash(client, day)

    def _submit(self, req: Request) -> Response:
        # 1. Size guard from Content-Length, before reading anything.
        raw_len = req.headers.get("Content-Length")
        length = int(raw_len) if raw_len is not None and raw_len.strip().isdigit() else -1
        if length < 0 or length > SUBMISSION_BODY_MAX:
            raise ApiError(413, "too_large", "The upload is too big. The limit is 3 MiB in total.", close=True)
        body = req.read(length)

        # 2. Rate limit (counted only when a submission is stored).
        limited = ApiError(429, "rate_limited",
                           f"You can send {SUBMISSIONS_PER_DAY} games a day. Please try again tomorrow.")
        if self.rate.get(self._rate_key(req.client), 0) >= SUBMISSIONS_PER_DAY:
            raise limited

        try:
            parts = parse_multipart(req.headers.get("Content-Type") or "", body)
        except ValueError as e:
            raise ApiError(400, "invalid_field", f"Send the form as multipart/form-data ({e}).")

        # 3. Honeypot: look like success, store nothing.
        if parts.get("website", (b"", None))[0]:
            return json_response(201, {"id": new_submission_id()})

        # 4. Meta.
        meta_raw = parts.get("meta")
        try:
            meta_obj = json.loads(meta_raw[0].decode("utf-8")) if meta_raw else None
        except (UnicodeDecodeError, ValueError):
            meta_obj = None
        meta = check_meta(meta_obj)

        # 5. ROM, then cover.
        if "rom" not in parts or not parts["rom"][0]:
            raise SubmissionError("invalid_rom", "No ROM file was sent.", "rom")
        rom = parts["rom"][0]
        info = check_rom(rom)
        if "cover" not in parts or not parts["cover"][0]:
            raise SubmissionError("invalid_cover", "No cover image was sent.", "cover")
        cover = parts["cover"][0]
        check_cover(cover)

        store = self.submissions
        with store.lock:
            # 6. Duplicates.
            try:
                live = rom_shas_of(load_games(read_catalog_text(self.site_dir)))
            except CatalogError as e:
                raise ApiError(500, "internal_error", f"Could not read the catalog: {e}")
            if info.sha256 in live:
                raise ApiError(409, "duplicate", "This ROM is already in the library.", "rom")
            if info.sha256 in store.pending_shas():
                raise ApiError(409, "duplicate", "This ROM has already been submitted and is waiting for review.",
                               "rom")
            # 7. Queue cap.
            if len(store.ids()) >= QUEUE_MAX:
                raise ApiError(503, "queue_full", "The review queue is full. Please try again in a few days.")
            # Re-check the rate limit under the lock so parallel requests cannot exceed it.
            key = self._rate_key(req.client)
            if self.rate.get(key, 0) >= SUBMISSIONS_PER_DAY:
                raise limited
            # 8. Store.
            sub_id = new_submission_id()
            while store.exists(sub_id):
                sub_id = new_submission_id()
            store.save(build_record(sub_id, iso_timestamp(time.time()), meta, info, len(cover)), rom, cover)
            self.rate[key] = self.rate.get(key, 0) + 1
        return json_response(201, {"id": sub_id})

    # --- /api/admin/submissions ------------------------------------------------------------
    def _authorize(self, req: Request) -> None:
        token = self.admin_token
        if len(token) < ADMIN_TOKEN_MIN:
            raise ApiError(503, "admin_disabled",
                           f"Admin routes are off: set {ADMIN_TOKEN_ENV} to at least {ADMIN_TOKEN_MIN} characters.")
        header = req.headers.get("Authorization") or ""
        given = header[7:] if header.startswith("Bearer ") else ""
        if not hmac.compare_digest(given.encode("utf-8"), token.encode("utf-8")):
            raise ApiError(401, "unauthorized", "Missing or wrong admin token.")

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
        too_large = ApiError(413, "too_large", "The request body is too large. The limit is 1 KB.", close=True)
        raw_len = req.headers.get("Content-Length")
        if raw_len is None:
            if req.headers.get("Transfer-Encoding"):
                raise too_large
            length = 0
        else:
            length = int(raw_len.strip()) if raw_len.strip().isdigit() else -1
        if length < 0 or length > STATS_BODY_MAX:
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
        if "slug" not in data:
            raise ApiError(400, "invalid_field", "slug is required.", "slug")
        if not isinstance(data["slug"], str):
            raise ApiError(400, "invalid_field", "slug must be text.", "slug")
        unknown_game = ApiError(404, "unknown_game", "There is no game with that slug.", "slug")
        if not is_valid_slug(data["slug"]):
            raise unknown_game
        if not is_valid_voter(data.get("voter")):
            raise ApiError(400, "invalid_field", "voter must be exactly 32 lowercase hex characters.", "voter")
        if is_like and not isinstance(data.get("liked"), bool):
            raise ApiError(400, "invalid_field", "liked must be true or false.", "liked")
        try:
            live_slugs = slugs_of(load_games(read_catalog_text(self.site_dir)))
        except CatalogError as e:
            raise ApiError(500, "internal", f"Could not read the catalog: {e}")
        if data["slug"] not in live_slugs:
            raise unknown_game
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


def _allow(method: str, allowed: str) -> None:
    if method not in [a.strip() for a in allowed.split(",")]:
        raise ApiError(405, "method_not_allowed", f"Use {allowed} here.", headers={"Allow": allowed})


def _reject_constant(name: str) -> Any:
    """json.loads hook: NaN and Infinity are not JSON."""
    raise ValueError(name)
