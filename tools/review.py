#!/usr/bin/env python3
"""Review pending game submissions on a Chromatic Hub deployment (or the local serve.py).

    export CHROMATIC_HUB_URL=https://chromatic-hub.pages.dev
    export CHROMATIC_HUB_ADMIN_TOKEN=...            # never passed on the command line
    python3 tools/review.py list
    python3 tools/review.py show <id>
    python3 tools/review.py fetch <id>              # downloads to .local/<id>/
    python3 tools/review.py approve <id> [--slug S] [--added-at YYYY-MM-DD] [--keep-remote] [--dry-run]
    python3 tools/review.py reject <id> --yes

`approve` downloads the submission, checks the ROM's size and SHA-256 against the record,
re-validates ROM, cover and fields locally, adds the game to site/games.json exactly as
add_game.py does, and only then deletes the remote submission. The submitter's contact email is
shown by `show` and never written into site/.
"""

import argparse
import datetime
import hashlib
import json
import os
import socket
import sys
import urllib.error
import urllib.request
from typing import Any, Dict, List, Optional, Tuple
from urllib.parse import urlsplit

import add_game
from catalog import CatalogError
from files import DEFAULT_PENDING_DIR, DEFAULT_SITE_DIR, atomic_write_bytes, is_same_or_inside
from rules import ADMIN_TOKEN_ENV, ADMIN_TOKEN_MIN, is_valid_id
from submission import SubmissionError, check_cover, check_meta, check_rom

URL_ENV = "CHROMATIC_HUB_URL"
USER_AGENT = "ChromaticHub-review/1.0 (owner tool; python-urllib)"
DEFAULT_TIMEOUT = 30.0
LOCAL_HOSTS = ("localhost", "127.0.0.1")


class ReviewError(Exception):
    """A failure to report to the owner in one or two plain lines."""


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    """Never follow redirects: urllib would resend the Authorization header to the new host."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):  # type: ignore[override]
        raise ReviewError(f"The server redirected to {newurl}; use that address as --url instead.")


def check_base_url(url: str) -> str:
    """Return the base URL without a trailing slash; refuse plain HTTP except for localhost."""
    try:
        parts = urlsplit(url)
        host = parts.hostname
    except ValueError:
        raise ReviewError(f"Not a valid URL: {url!r}")
    if parts.scheme not in ("http", "https") or not host:
        raise ReviewError(f"--url must start with https:// (got {url!r})")
    if parts.scheme == "http" and host not in LOCAL_HOSTS:
        raise ReviewError(f"Refusing to send the admin token over plain HTTP to {host}; use https://.")
    if parts.query or parts.fragment:
        raise ReviewError("--url must not contain a query string or fragment")
    return url.rstrip("/")


class AdminClient:
    def __init__(self, base_url: str, token: str, timeout: float = DEFAULT_TIMEOUT) -> None:
        self.base = check_base_url(base_url)
        self.token = token
        self.timeout = timeout
        self.opener = urllib.request.build_opener(_NoRedirect)

    def request(self, method: str, path: str) -> Tuple[bytes, str]:
        """Return (body, content type). Raises ReviewError with a helpful message on failure."""
        req = urllib.request.Request(self.base + path, method=method, headers={
            "Authorization": f"Bearer {self.token}",
            "User-Agent": USER_AGENT,
            "Accept": "application/json, application/octet-stream, image/png",
        })
        try:
            with self.opener.open(req, timeout=self.timeout) as r:
                return r.read(), r.headers.get("Content-Type", "")
        except urllib.error.HTTPError as e:
            raise ReviewError(self._http_error_message(e))
        except urllib.error.URLError as e:
            reason = e.reason
            if isinstance(reason, (socket.timeout, TimeoutError)):
                raise ReviewError(f"Timed out after {self.timeout:g}s waiting for {self.base}.")
            raise ReviewError(f"Cannot reach {self.base}: {reason}")
        except (socket.timeout, TimeoutError):
            raise ReviewError(f"Timed out after {self.timeout:g}s waiting for {self.base}.")
        except (ConnectionError, OSError) as e:
            raise ReviewError(f"Connection to {self.base} failed: {e}")

    def _http_error_message(self, e: urllib.error.HTTPError) -> str:
        code, message = "", ""
        try:
            err = json.loads(e.read().decode("utf-8")).get("error") or {}
            code, message = str(err.get("code") or ""), str(err.get("message") or "")
        except (ValueError, AttributeError, OSError):
            pass
        if e.code == 401:
            return f"The server rejected the admin token (401). Check {ADMIN_TOKEN_ENV} matches ADMIN_TOKEN on the server."
        if e.code == 503 and code == "admin_disabled":
            return ("Admin routes are disabled on the server (503 admin_disabled): set the ADMIN_TOKEN "
                    f"secret to at least {ADMIN_TOKEN_MIN} characters and redeploy.")
        if e.code == 404 and code == "not_found":
            return f"Not found (404): {message or 'no such submission'}"
        detail = f"{code}: {message}" if code else (e.reason or "")
        return f"Server returned HTTP {e.code} for {e.url}: {detail}".rstrip(": ")

    def json(self, method: str, path: str) -> Any:
        body, _ = self.request(method, path)
        try:
            return json.loads(body.decode("utf-8"))
        except (UnicodeDecodeError, ValueError):
            raise ReviewError(f"The server sent something that is not JSON for {path}.")

    def list(self) -> List[Dict[str, Any]]:
        data = self.json("GET", "/api/admin/submissions")
        subs = data.get("submissions") if isinstance(data, dict) else None
        if not isinstance(subs, list):
            raise ReviewError("Unexpected response from the list endpoint.")
        return [s for s in subs if isinstance(s, dict)]

    def record(self, sub_id: str) -> Dict[str, Any]:
        data = self.json("GET", f"/api/admin/submissions/{sub_id}")
        if not isinstance(data, dict):
            raise ReviewError("Unexpected response for the submission record.")
        return data

    def rom(self, sub_id: str) -> bytes:
        return self.request("GET", f"/api/admin/submissions/{sub_id}/rom")[0]

    def cover(self, sub_id: str) -> bytes:
        return self.request("GET", f"/api/admin/submissions/{sub_id}/cover")[0]

    def delete(self, sub_id: str) -> None:
        data = self.json("DELETE", f"/api/admin/submissions/{sub_id}")
        if not (isinstance(data, dict) and data.get("deleted") is True):
            raise ReviewError("The server did not confirm the deletion.")


# --- helpers ----------------------------------------------------------------------------

def require_id(sub_id: str) -> str:
    if not is_valid_id(sub_id):
        raise ReviewError(f"{sub_id!r} is not a submission id (they look like lz3k9q2a-1f2e3d4c).")
    return sub_id


def download(client: AdminClient, sub_id: str) -> Tuple[Dict[str, Any], bytes, bytes]:
    """Record, ROM and cover, with the ROM checked against the record's size and SHA-256."""
    record = client.record(sub_id)
    rom = client.rom(sub_id)
    cover = client.cover(sub_id)
    want = record.get("rom") if isinstance(record.get("rom"), dict) else {}
    sha = hashlib.sha256(rom).hexdigest()
    if want.get("sizeBytes") != len(rom):
        raise ReviewError(f"Downloaded ROM is {len(rom)} bytes but the record says {want.get('sizeBytes')!r}.")
    if want.get("sha256") != sha:
        raise ReviewError(f"Downloaded ROM's SHA-256 is {sha}, not {want.get('sha256')!r} as recorded.")
    return record, rom, cover


def record_meta(record: Dict[str, Any]) -> Dict[str, Any]:
    """Turn a stored record back into upload-form fields so the same rules can be re-applied."""
    creator = record.get("creator") if isinstance(record.get("creator"), dict) else {}
    meta: Dict[str, Any] = {
        "title": record.get("title"),
        "description": record.get("description"),
        "creatorName": creator.get("name"),
        "creatorUrl": creator.get("url"),
        "tags": record.get("tags"),
        "sourceUrl": record.get("sourceUrl"),
        "license": record.get("license"),
        "concept": record.get("concept"),
        "verifiedOnChromatic": record.get("verifiedOnChromatic"),
        "contactEmail": record.get("contactEmail"),
        "confirmOriginal": True,
    }
    return meta


def fmt_size(n: Any) -> str:
    if not isinstance(n, int):
        return "?"
    return f"{n // 1024} KB" if n >= 1024 else f"{n} B"


def one_line(value: Any, width: int) -> str:
    s = " ".join(str(value if value is not None else "").split())
    return s if len(s) <= width else s[: width - 1] + "…"


# --- commands ---------------------------------------------------------------------------

def cmd_list(client: AdminClient, args: argparse.Namespace) -> int:
    subs = client.list()
    if not subs:
        print("No pending submissions.")
        return 0
    rows = [("ID", "RECEIVED (UTC)", "SIZE", "TITLE", "CREATOR")]
    for s in subs:
        received = str(s.get("receivedAt") or "")[:16].replace("T", " ")
        rows.append((one_line(s.get("id"), 22), received, fmt_size(s.get("sizeBytes")),
                     one_line(s.get("title"), 36), one_line(s.get("creatorName"), 24)))
    widths = [max(len(r[i]) for r in rows) for i in range(len(rows[0]))]
    for r in rows:
        print("  ".join(c.ljust(widths[i]) if i != 2 else c.rjust(widths[i]) for i, c in enumerate(r)).rstrip())
    print(f"{len(subs)} pending submission{'s' if len(subs) != 1 else ''}.")
    return 0


def cmd_show(client: AdminClient, args: argparse.Namespace) -> int:
    rec = client.record(require_id(args.id))
    creator = rec.get("creator") if isinstance(rec.get("creator"), dict) else {}
    rom = rec.get("rom") if isinstance(rec.get("rom"), dict) else {}
    cover = rec.get("cover") if isinstance(rec.get("cover"), dict) else {}
    lines = [
        ("id", rec.get("id")),
        ("received", rec.get("receivedAt")),
        ("title", rec.get("title")),
        ("creator", creator.get("name")),
        ("creator url", creator.get("url")),
        ("tags", ", ".join(map(str, rec.get("tags") or []))),
        ("source", rec.get("sourceUrl")),
        ("license", rec.get("license")),
        ("verified", "yes" if rec.get("verifiedOnChromatic") else "no"),
        ("ROM", f"{rom.get('sizeBytes')} bytes, colour {rom.get('cgb')}, header title {rom.get('headerTitle')!r}"),
        ("ROM sha256", rom.get("sha256")),
        ("cover", f"{cover.get('sizeBytes')} bytes"),
        ("contact", f"{rec.get('contactEmail')}  (private: never publish)"),
    ]
    for label, value in lines:
        if value not in (None, ""):
            print(f"{label:>12}  {value}")
    print(f"{'description':>12}  " + str(rec.get("description") or "").replace("\n", "\n" + " " * 14))
    if rec.get("concept"):
        print(f"{'concept':>12}  " + str(rec["concept"]).replace("\n", "\n" + " " * 14))
    return 0


def cmd_fetch(client: AdminClient, args: argparse.Namespace) -> int:
    sub_id = require_id(args.id)
    if is_same_or_inside(args.pending_dir, args.site_dir):
        raise ReviewError("--pending-dir must not be inside the site folder (everything there is public).")
    record, rom, cover = download(client, sub_id)
    dest = os.path.join(args.pending_dir, sub_id)
    os.makedirs(dest, exist_ok=True)
    atomic_write_bytes(os.path.join(dest, "record.json"),
                       (json.dumps(record, indent=2, ensure_ascii=False) + "\n").encode("utf-8"))
    atomic_write_bytes(os.path.join(dest, "rom.gbc"), rom)
    atomic_write_bytes(os.path.join(dest, "cover.png"), cover)
    print(f"Saved record.json, rom.gbc and cover.png to {dest}")
    print(f"Try it locally: open play/index.html in the browser, or inspect it with "
          f"python3 tools/gbrom.py {os.path.join(dest, 'rom.gbc')}")
    return 0


def cmd_approve(client: AdminClient, args: argparse.Namespace) -> int:
    sub_id = require_id(args.id)
    record, rom, cover = download(client, sub_id)
    try:
        meta = check_meta(record_meta(record))
        check_rom(rom)
        check_cover(cover)
    except SubmissionError as e:
        raise ReviewError(f"Submission fails the upload rules ({e.field or e.code}): {e.message}")

    fields = add_game.GameFields(
        title=meta["title"], description=meta["description"], creator=meta["creatorName"],
        tags=meta["tags"], added_at=args.added_at, creator_url=meta.get("creatorUrl"),
        slug=args.slug, source_url=meta.get("sourceUrl"), license=meta.get("license"),
        concept=meta.get("concept"), verified=meta["verifiedOnChromatic"],
    )
    try:
        plan = add_game.plan_game(args.site_dir, fields, rom, "rom.gbc", cover, f"submission {sub_id}")
    except (add_game.AddError, CatalogError) as e:
        msg = str(e)
        raise ReviewError(f"Not approved:\n{msg}" if msg.startswith("  - ") else f"Not approved: {msg}")

    entry = plan["entry"]
    slug = entry["slug"]
    if args.dry_run:
        print(f"Would add {entry['title']!r} as {slug!r} (dry run: nothing written, remote kept).")
        print(json.dumps(entry, indent=2, ensure_ascii=False))
        return 0

    try:
        add_game.apply(plan, args.site_dir)
    except OSError as e:
        raise ReviewError(f"Not approved: could not write the game: {e}")
    print(f"Added {entry['title']!r} as {slug!r}: site/games/{slug}/{slug}.gbc, cover.png, games.json")

    status = 0
    if args.keep_remote:
        print(f"Kept the remote submission {sub_id} (--keep-remote).")
    else:
        try:
            client.delete(sub_id)
            print(f"Deleted the remote submission {sub_id}.")
        except ReviewError as e:
            print(f"Warning: the game was added, but deleting the remote submission failed: {e}", file=sys.stderr)
            print(f"Run: python3 tools/review.py reject {sub_id} --yes", file=sys.stderr)
            status = 1

    site_opt = "" if os.path.abspath(args.site_dir) == os.path.abspath(DEFAULT_SITE_DIR) \
        else f" --site-dir {args.site_dir}"
    print("Next steps:")
    print(f"  1. Preview: python3 tools/serve.py --port 8113{site_opt}  then open "
          f"http://127.0.0.1:8113/game.html?g={slug}")
    print(f"  2. Package: python3 tools/package.py{site_opt}")
    print("  3. Upload chromatic-hub-site.zip in the Cloudflare Pages dashboard (new deployment).")
    return status


def cmd_reject(client: AdminClient, args: argparse.Namespace) -> int:
    sub_id = require_id(args.id)
    if not args.yes:
        raise ReviewError("Not rejected: pass --yes to delete the submission for good.")
    client.delete(sub_id)
    print(f"Rejected and deleted submission {sub_id}.")
    return 0


COMMANDS = {"list": cmd_list, "show": cmd_show, "fetch": cmd_fetch, "approve": cmd_approve,
            "reject": cmd_reject}


def parse_args(argv: Optional[List[str]]) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Review pending Chromatic Hub submissions. The admin token is read only from "
        f"the environment variable {ADMIN_TOKEN_ENV}.",
    )
    parser.add_argument("--url", default=os.environ.get(URL_ENV),
                        help=f"site address, e.g. https://chromatic-hub.pages.dev (default: env {URL_ENV})")
    parser.add_argument("--timeout", type=float, default=DEFAULT_TIMEOUT,
                        help=f"seconds to wait for the server (default: {DEFAULT_TIMEOUT:g})")
    parser.add_argument("--site-dir", default=DEFAULT_SITE_DIR,
                        help="site folder to add approved games to (default: the site/ folder next to tools/)")
    parser.add_argument("--pending-dir", default=DEFAULT_PENDING_DIR,
                        help="where fetch saves submissions (default: .local/ at the project root)")
    sub = parser.add_subparsers(dest="command", metavar="COMMAND")
    sub.required = True
    sub.add_parser("list", help="list pending submissions, oldest first")
    p = sub.add_parser("show", help="show one submission, including the private contact email")
    p.add_argument("id")
    p = sub.add_parser("fetch", help="download a submission to <pending dir>/<id>/")
    p.add_argument("id")
    p = sub.add_parser("approve", help="add a submission to the catalog, then delete it remotely")
    p.add_argument("id")
    p.add_argument("--slug", help="URL name (default: made from the title)")
    p.add_argument("--added-at", default=datetime.date.today().isoformat(),
                   help="date added as YYYY-MM-DD (default: today)")
    p.add_argument("--keep-remote", action="store_true", help="do not delete the remote submission")
    p.add_argument("--dry-run", action="store_true", help="check everything and show the entry; change nothing")
    p = sub.add_parser("reject", help="delete a submission without adding it")
    p.add_argument("id")
    p.add_argument("--yes", action="store_true", help="confirm the deletion")
    return parser.parse_args(argv)


def main(argv: Optional[List[str]] = None) -> int:
    args = parse_args(argv)
    try:
        if not args.url:
            raise ReviewError(f"Set {URL_ENV} or pass --url (e.g. https://chromatic-hub.pages.dev).")
        token = os.environ.get(ADMIN_TOKEN_ENV, "")
        if not token:
            raise ReviewError(f"Set the admin token in the environment variable {ADMIN_TOKEN_ENV}.")
        client = AdminClient(args.url, token, args.timeout)
        return COMMANDS[args.command](client, args)
    except ReviewError as e:
        print(str(e), file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
