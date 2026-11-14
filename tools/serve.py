#!/usr/bin/env python3
"""Preview the site locally, with the whole HTTP API, on 127.0.0.1 only.

    python3 tools/serve.py                      # http://127.0.0.1:8000/
    python3 tools/serve.py --port 8113 --pending-dir /tmp/pending --stats-db /tmp/stats.sqlite3

Static files come from site/ with Cache-Control: no-store, so a reload always shows the latest
edits (site/_headers, the production caching rules, is deliberately not applied); .wasm is
served as application/wasm and .gbc as application/octet-stream. The Cloudflare files
(/_worker.js, /_routes.json, /_headers) are hidden, as in production. Every /api/ path is
answered by localapi.py, the local copy of site/_worker.js: submissions are stored in
.local/<id>/, ROM bans in .local/bans.json, reports in .local/reports/ and play counts and likes
in .local/stats.sqlite3 unless --pending-dir or --stats-db say otherwise.

The admin page is at /admin/ (sign in with the admin token). With --admin-host it and its
sign-in cookie work only for requests to that host name, as ADMIN_HOST does in production.
"""

import argparse
import functools
import os
import sys
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from typing import Any, List, Optional, Tuple
from urllib.parse import urlsplit

from files import DEFAULT_PENDING_DIR, DEFAULT_SITE_DIR, STATS_DB_NAME, WORKER_PATH
from localapi import DEFAULT_TOKEN, LocalApi, Request, Response
from moderation import WordFilter
from rules import ADMIN_TOKEN_ENV, ADMIN_TOKEN_MIN
from statsdb import StatsStore

HOST = "127.0.0.1"
HIDDEN_STATIC = {"/_worker.js", "/_routes.json", "/_headers"}  # never served as static files, as in production


class PreviewHandler(SimpleHTTPRequestHandler):
    extensions_map = {
        **SimpleHTTPRequestHandler.extensions_map,
        ".wasm": "application/wasm",
        ".gbc": "application/octet-stream",
        ".gb": "application/octet-stream",
        ".js": "text/javascript",
        ".mjs": "text/javascript",
        ".json": "application/json",
        ".css": "text/css",
        ".svg": "image/svg+xml",
        ".png": "image/png",
        ".html": "text/html",
    }

    def __init__(self, *args: Any, api: Optional[LocalApi] = None, **kwargs: Any) -> None:
        self.api = api
        super().__init__(*args, **kwargs)

    # Default every response to no-store unless it set its own Cache-Control.
    def send_header(self, keyword: str, value: str) -> None:
        if keyword.lower() == "cache-control":
            self._cache_control_sent = True
        super().send_header(keyword, value)

    def end_headers(self) -> None:
        if not getattr(self, "_cache_control_sent", False):
            self.send_header("Cache-Control", "no-store")
        self._cache_control_sent = False
        super().end_headers()

    def _route_path(self) -> str:
        return urlsplit(self.path).path

    def _is_api(self) -> bool:
        return self.api is not None and self._route_path().startswith("/api/")

    def _is_hidden(self) -> bool:
        """The Cloudflare files, and the admin page when asked for on a host other than --admin-host."""
        path = self._route_path()
        if path in HIDDEN_STATIC:
            return True
        is_admin = path == "/admin" or path.startswith("/admin/")
        host = self.api.admin_host if self.api is not None else None
        hostname = urlsplit("http://" + (self.headers.get("Host") or "")).hostname or ""
        return is_admin and host is not None and hostname.lower() != host

    def do_GET(self) -> None:
        if self._is_api():
            return self._handle_api()
        if self._is_hidden():
            return self.send_error(404)
        super().do_GET()

    def do_HEAD(self) -> None:
        if self._is_api():
            return self._handle_api()
        if self._is_hidden():
            return self.send_error(404)
        super().do_HEAD()

    def _api_only(self) -> None:
        if self._is_api():
            return self._handle_api()
        self.send_error(405)

    do_POST = do_DELETE = do_PUT = do_PATCH = do_OPTIONS = _api_only

    def _handle_api(self) -> None:
        assert self.api is not None
        req = Request(method=self.command, path=self._route_path(), headers=self.headers,
                      client=self.headers.get("CF-Connecting-IP") or self.client_address[0],
                      read=self.rfile.read)
        self._send(self.api.handle(req))

    def _send(self, res: Response) -> None:
        if res.close:
            self.close_connection = True
        self.send_response(res.status)
        self.send_header("Content-Type", res.content_type)
        self.send_header("Content-Length", str(len(res.body)))
        for k, v in res.headers.items():
            self.send_header(k, v)
        if self.close_connection:
            self.send_header("Connection", "close")
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(res.body)


class PreviewServer(ThreadingHTTPServer):
    """A page loads its whole ES-module graph at once; the default backlog of 5 drops some
    of those connections, which leaves the page stuck loading."""
    request_queue_size = 128


def make_server(site_dir: str, port: int, pending_dir: str = DEFAULT_PENDING_DIR,
                admin_token: Optional[str] = None, handler_class: type = PreviewHandler,
                host: str = HOST, stats_db: Optional[str] = None,
                worker_path: str = WORKER_PATH, admin_host: Optional[str] = None) -> Tuple[ThreadingHTTPServer, LocalApi]:
    """stats_db: sqlite3 file for play counts and likes (default <pending_dir>/stats.sqlite3);
    pass "" to run without stats (the routes then answer 503 stats_unavailable). The moderation
    word lists and the stats SQL are read from worker_path. admin_host: as ADMIN_HOST."""
    site_dir = os.path.abspath(site_dir)
    pending_dir = os.path.abspath(pending_dir)
    stats = None
    if stats_db != "":
        db_path = stats_db if stats_db is not None else os.path.join(pending_dir, STATS_DB_NAME)
        stats = StatsStore(db_path if db_path == ":memory:" else os.path.abspath(db_path), worker_path)
    api = LocalApi(site_dir, pending_dir, admin_token, stats, WordFilter.from_worker(worker_path), admin_host)
    handler = functools.partial(handler_class, directory=site_dir, api=api)
    return PreviewServer((host, port), handler), api


def parse_args(argv: Optional[List[str]]) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Preview the site locally (bound to 127.0.0.1), with a local copy of the "
        f"HTTP API under /api/. Admin token: env {ADMIN_TOKEN_ENV} (default {DEFAULT_TOKEN}).")
    parser.add_argument("--port", type=int, default=8000, help="port to listen on (default: 8000)")
    parser.add_argument("--site-dir", default=DEFAULT_SITE_DIR,
                        help="site folder to serve (default: the site/ folder next to tools/)")
    parser.add_argument("--pending-dir", default=DEFAULT_PENDING_DIR,
                        help="where submissions are stored (default: .local/ at the project root)")
    parser.add_argument("--stats-db", default=None,
                        help=f"sqlite3 file for play counts and likes (default: {STATS_DB_NAME} in the pending folder)")
    parser.add_argument("--admin-host", default=None,
                        help="serve the admin page and its sign-in only on this host name, as ADMIN_HOST does "
                             "(default: any host)")
    return parser.parse_args(argv)


def main(argv: Optional[List[str]] = None) -> int:
    args = parse_args(argv)
    if not os.path.isdir(args.site_dir):
        print(f"No such folder: {args.site_dir}", file=sys.stderr)
        return 1
    token = os.environ.get(ADMIN_TOKEN_ENV, DEFAULT_TOKEN)
    try:
        server, api = make_server(args.site_dir, args.port, args.pending_dir, token, stats_db=args.stats_db,
                                  admin_host=args.admin_host)
    except OSError as e:
        print(f"Cannot listen on {HOST}:{args.port}: {e}", file=sys.stderr)
        return 1
    print(f"Serving {os.path.abspath(args.site_dir)} at http://{HOST}:{args.port}/  (Ctrl+C to stop)")
    print(f"Upload API at http://{HOST}:{args.port}/api/, submissions in {api.submissions.pending_dir}")
    if api.stats is not None:
        print(f"Stats API (plays, likes) stored in {api.stats.db_path}")
    if len(token) < ADMIN_TOKEN_MIN:
        print(f"Admin routes are off: {ADMIN_TOKEN_ENV} is shorter than {ADMIN_TOKEN_MIN} characters.")
    elif token == DEFAULT_TOKEN:
        print(f"Admin token: the local default ({ADMIN_TOKEN_ENV} is not set).")
    if len(token) >= ADMIN_TOKEN_MIN:
        print(f"Admin page at http://{args.admin_host or HOST}:{args.port}/admin/ (publishing writes into "
              f"{os.path.abspath(args.site_dir)})")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print()
    finally:
        server.server_close()
        api.close()
    return 0


if __name__ == "__main__":
    sys.exit(main())
