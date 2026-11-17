#!/usr/bin/env python3
"""Review pending game submissions on a Brew Retro deployment (or the local serve.py).

    export BREW_RETRO_URL=https://playbrewretro.com
    export BREW_RETRO_ADMIN_TOKEN=...            # never passed on the command line
    python3 tools/review.py list
    python3 tools/review.py show <id>
    python3 tools/review.py fetch <id>              # downloads to .local/<id>/
    python3 tools/review.py approve <id> [--slug S] [--added-at YYYY-MM-DD] [--keep-remote] [--dry-run]
    python3 tools/review.py approve <id> [--updated-at YYYY-MM-DD] [--as-new ...]   # an update
    python3 tools/review.py reject <id> --yes [--ban] [--reason TEXT]
    python3 tools/review.py bans
    python3 tools/review.py ban <sha256> [--reason TEXT]
    python3 tools/review.py unban <sha256> --yes
    python3 tools/review.py reports
    python3 tools/review.py report <id>
    python3 tools/review.py dismiss <id> --yes
    python3 tools/review.py feedback
    python3 tools/review.py feedback-show <id>
    python3 tools/review.py feedback-done <id> --yes

`list` and `show` include the review flags the server set (crude language, a commercial name,
contact details, a suspicious link). `approve` downloads the submission, checks the ROM's size
and SHA-256 against the record, re-validates ROM, cover and fields locally, adds the game to
site/games.json exactly as add_game.py does, and only then deletes the remote submission. A
submission that is a new version of a live game (its record `updates` a slug) is approved as an
update of that game, as the admin page's Publish update: the ROM, cover and entry are replaced,
keeping the slug and addedAt and setting updatedAt; `--as-new` adds it as a new game instead.
`reject --ban` also bans the ROM's SHA-256 so it cannot be submitted again. `feedback` lists
what visitors said about the site itself; `feedback-done` deletes one once dealt with. Contact
emails (of submitters, of people who report a game and of people who send feedback) are shown by
`show`, `report` and `feedback-show` only and are never written into site/.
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
from rules import ADMIN_TOKEN_ENV, ADMIN_TOKEN_MIN, SHA256_RE, is_valid_id
from submission import SubmissionError, check_cover, check_meta, check_rom, record_meta

URL_ENV = "BREW_RETRO_URL"
USER_AGENT = "BrewRetro-review/1.0 (owner tool; python-urllib)"
DEFAULT_TIMEOUT = 30.0
LOCAL_HOSTS = ("localhost", "127.0.0.1")
REVIEW_CHECKLIST = (
    "Play it: it boots and is a real game.",
    "The cover is appropriate.",
    "The title, description and other text are fine.",
    "The links go where they say.",
    "It is the uploader's own work (not someone else's game, characters, music or art).",
)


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

    def request(self, method: str, path: str, body: Any = None) -> Tuple[bytes, str]:
        """Return (body, content type); `body` is sent as JSON. Raises ReviewError on failure."""
        headers = {
            "Authorization": f"Bearer {self.token}",
            "User-Agent": USER_AGENT,
            "Accept": "application/json, application/octet-stream, image/png",
        }
        data = None
        if body is not None:
            data = json.dumps(body).encode("utf-8")
            headers["Content-Type"] = "application/json"
        req = urllib.request.Request(self.base + path, data=data, method=method, headers=headers)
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
            return f"Not found (404): {message or 'no such item'}"
        detail = f"{code}: {message}" if code else (e.reason or "")
        return f"Server returned HTTP {e.code} for {e.url}: {detail}".rstrip(": ")

    def json(self, method: str, path: str, body: Any = None) -> Any:
        body, _ = self.request(method, path, body)
        try:
            return json.loads(body.decode("utf-8"))
        except (UnicodeDecodeError, ValueError):
            raise ReviewError(f"The server sent something that is not JSON for {path}.")

    def list(self) -> List[Dict[str, Any]]:
        return self._items("/api/admin/submissions", "submissions")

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
        self._confirm(self.json("DELETE", f"/api/admin/submissions/{sub_id}"), "deleted")

    def bans(self) -> List[Dict[str, Any]]:
        return self._items("/api/admin/bans", "bans")

    def ban(self, sha: str, reason: Optional[str]) -> None:
        body: Dict[str, Any] = {"sha256": sha}
        if reason:
            body["reason"] = reason
        self._confirm(self.json("POST", "/api/admin/bans", body), "banned")

    def unban(self, sha: str) -> None:
        self._confirm(self.json("DELETE", f"/api/admin/bans/{sha}"), "deleted")

    def reports(self) -> List[Dict[str, Any]]:
        return self._items("/api/admin/reports", "reports")

    def report(self, rep_id: str) -> Dict[str, Any]:
        data = self.json("GET", f"/api/admin/reports/{rep_id}")
        if not isinstance(data, dict):
            raise ReviewError("Unexpected response for the report.")
        return data

    def dismiss(self, rep_id: str) -> None:
        self._confirm(self.json("DELETE", f"/api/admin/reports/{rep_id}"), "deleted")

    def feedback(self) -> List[Dict[str, Any]]:
        return self._items("/api/admin/feedback", "feedback")

    def feedback_item(self, item_id: str) -> Dict[str, Any]:
        data = self.json("GET", f"/api/admin/feedback/{item_id}")
        if not isinstance(data, dict):
            raise ReviewError("Unexpected response for the feedback.")
        return data

    def feedback_done(self, item_id: str) -> None:
        self._confirm(self.json("DELETE", f"/api/admin/feedback/{item_id}"), "deleted")

    def _items(self, path: str, key: str) -> List[Dict[str, Any]]:
        data = self.json("GET", path)
        items = data.get(key) if isinstance(data, dict) else None
        if not isinstance(items, list):
            raise ReviewError(f"Unexpected response from {path}.")
        return [i for i in items if isinstance(i, dict)]

    @staticmethod
    def _confirm(data: Any, key: str) -> None:
        if not (isinstance(data, dict) and data.get(key) is True):
            raise ReviewError(f"The server did not confirm the change ({key}).")


# --- helpers ----------------------------------------------------------------------------

def require_id(sub_id: str, what: str = "submission") -> str:
    if not is_valid_id(sub_id):
        raise ReviewError(f"{sub_id!r} is not a {what} id (they look like lz3k9q2a-1f2e3d4c).")
    return sub_id


def require_sha(sha: str) -> str:
    sha = sha.strip().lower()
    if not SHA256_RE.match(sha):
        raise ReviewError(f"{sha!r} is not a SHA-256 (64 hex characters, as printed by show or remove_game.py).")
    return sha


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


def fmt_size(n: Any) -> str:
    if not isinstance(n, int):
        return "?"
    return f"{n // 1024} KB" if n >= 1024 else f"{n} B"


def one_line(value: Any, width: int) -> str:
    s = " ".join(str(value if value is not None else "").split())
    return s if len(s) <= width else s[: width - 1] + "…"


def print_table(rows: List[Tuple[str, ...]], right: Tuple[int, ...] = ()) -> None:
    """Rows of cells in aligned columns; the first row is the header. `right`: right-aligned columns."""
    widths = [max(len(r[i]) for r in rows) for i in range(len(rows[0]))]
    for r in rows:
        print("  ".join(c.rjust(widths[i]) if i in right else c.ljust(widths[i]) for i, c in enumerate(r)).rstrip())


def fmt_time(value: Any) -> str:
    return str(value or "")[:16].replace("T", " ")


def plural(n: int, word: str) -> str:
    return f"{n} {word}{'' if n == 1 else 's'}"


# --- commands ---------------------------------------------------------------------------

def cmd_list(client: AdminClient, args: argparse.Namespace) -> int:
    subs = client.list()
    if not subs:
        print("No pending submissions.")
        return 0
    rows = [("ID", "RECEIVED (UTC)", "SIZE", "FLAGS", "TITLE", "CREATOR")]
    flagged = 0
    for s in subs:
        n = s.get("flags") if isinstance(s.get("flags"), int) else 0
        flagged += n > 0
        title = s.get("title")
        if isinstance(s.get("updates"), str):
            title = f"{title} (update of {s['updates']})"
        rows.append((one_line(s.get("id"), 22), fmt_time(s.get("receivedAt")), fmt_size(s.get("sizeBytes")),
                     str(n) if n else "-", one_line(title, 48), one_line(s.get("creatorName"), 24)))
    print_table(rows, right=(2, 3))
    note = f" ({flagged} flagged for a closer look: see show <id>)" if flagged else ""
    print(f"{plural(len(subs), 'pending submission')}{note}.")
    return 0


def cmd_show(client: AdminClient, args: argparse.Namespace) -> int:
    rec = client.record(require_id(args.id))
    creator = rec.get("creator") if isinstance(rec.get("creator"), dict) else {}
    rom = rec.get("rom") if isinstance(rec.get("rom"), dict) else {}
    cover = rec.get("cover") if isinstance(rec.get("cover"), dict) else {}
    lines = [
        ("id", rec.get("id")),
        ("received", rec.get("receivedAt")),
        ("updates", f"{rec['updates']}  (a new version of this live game: game.html?g={rec['updates']})"
         if isinstance(rec.get("updates"), str) else None),
        ("title", rec.get("title")),
        ("how to play", rec.get("controls")),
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
    flags = [f for f in rec.get("flags") or [] if isinstance(f, dict)]
    print(f"{'flags':>12}  " + ("none" if not flags else plural(len(flags), "flag")))
    for f in flags:
        print(f"{'':>12}  - {f.get('type')} in {f.get('field')}: {f.get('note')}")
    print("Before approving, check:")
    for item in REVIEW_CHECKLIST:
        print(f"  [ ] {item}")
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

    updating = "updates" in meta and not args.as_new
    if updating and args.slug:
        raise ReviewError(f"Not approved: this is an update of {meta['updates']!r}, which keeps its URL name; "
                          "leave out --slug, or pass --as-new to add it as a new game.")
    if args.as_new and "updates" not in meta:
        raise ReviewError("Not approved: --as-new is for a submission that updates a live game, and this one does not.")
    fields = add_game.fields_from_meta(meta, args.added_at, meta["updates"] if updating else args.slug)
    try:
        if updating:
            fields.updated_at = args.updated_at
            plan = add_game.plan_update(args.site_dir, fields, meta["updates"], rom, cover)
        else:
            plan = add_game.plan_game(args.site_dir, fields, rom, "rom.gbc", cover, f"submission {sub_id}")
    except (add_game.AddError, CatalogError) as e:
        msg = str(e)
        hint = "\n  (pass --as-new to add it as a new game instead)" if updating and "not in the catalog" in msg else ""
        raise ReviewError((f"Not approved:\n{msg}" if msg.startswith("  - ") else f"Not approved: {msg}") + hint)

    entry = plan["entry"]
    slug = entry["slug"]
    verb = "update" if updating else "add"
    if args.dry_run:
        print(f"Would {verb} {entry['title']!r} as {slug!r} (dry run: nothing written, remote kept).")
        if updating:
            print_changes(plan["old"], entry)
        print(json.dumps(entry, indent=2, ensure_ascii=False))
        return 0

    try:
        (add_game.apply_update if updating else add_game.apply)(plan, args.site_dir)
    except OSError as e:
        raise ReviewError(f"Not approved: could not write the game: {e}")
    if updating:
        print(f"Updated {slug!r} to the new version of {entry['title']!r}: site/games/{slug}/{slug}.gbc, cover.png, "
              f"games.json (added {entry['addedAt']}, updated {entry['updatedAt']}; plays and likes stay)")
        print_changes(plan["old"], entry)
    else:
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
    print("  2. Commit the new game and push: Cloudflare Pages builds and deploys it.")
    return status


# The entry fields an update can change, in the words the admin page's comparison uses.
CHANGE_FIELDS = (("title", "title"), ("description", "description"), ("controls", "how to play"),
                 ("creator", "creator"), ("tags", "tags"), ("sourceUrl", "source code"), ("license", "license"),
                 ("concept", "concept"), ("verifiedOnChromatic", "played on a Chromatic"))


def print_changes(old: Dict[str, Any], new: Dict[str, Any]) -> None:
    """What an update changes in the entry, one line per field that differs."""
    lines = []
    for key, label in CHANGE_FIELDS:
        if old.get(key) != new.get(key):
            lines.append(f"  {label}: {json.dumps(old.get(key), ensure_ascii=False)} -> "
                         f"{json.dumps(new.get(key), ensure_ascii=False)}")
    old_rom = old.get("rom") if isinstance(old.get("rom"), dict) else {}
    lines.append(f"  ROM: {old_rom.get('sizeBytes')} bytes {str(old_rom.get('sha256'))[:12]} -> "
                 f"{new['rom']['sizeBytes']} bytes {new['rom']['sha256'][:12]}")
    print("What changes:")
    print("\n".join(lines))


def cmd_reject(client: AdminClient, args: argparse.Namespace) -> int:
    sub_id = require_id(args.id)
    if args.reason and not args.ban:
        raise ReviewError("Not rejected: --reason is the ban reason, so it only goes with --ban.")
    if not args.yes:
        raise ReviewError("Not rejected: pass --yes to delete the submission for good.")
    if args.ban:
        # Ban first: if the deletion then fails, the ROM still cannot come back.
        rom = client.record(sub_id).get("rom")
        sha = rom.get("sha256") if isinstance(rom, dict) else None
        if not isinstance(sha, str) or not SHA256_RE.match(sha):
            raise ReviewError("Not rejected: the record has no ROM SHA-256 to ban.")
        client.ban(sha, args.reason)
        print(f"Banned ROM {sha}.")
    client.delete(sub_id)
    print(f"Rejected and deleted submission {sub_id}.")
    return 0


def cmd_bans(client: AdminClient, args: argparse.Namespace) -> int:
    bans = client.bans()
    if not bans:
        print("No banned ROMs.")
        return 0
    rows = [("SHA-256", "BANNED (UTC)", "REASON")]
    rows += [(str(b.get("sha256")), fmt_time(b.get("at")), one_line(b.get("reason") or "-", 60)) for b in bans]
    print_table(rows)
    print(f"{plural(len(bans), 'banned ROM')}.")
    return 0


def cmd_ban(client: AdminClient, args: argparse.Namespace) -> int:
    sha = require_sha(args.sha256)
    client.ban(sha, args.reason)
    print(f"Banned ROM {sha}: it can no longer be submitted.")
    return 0


def cmd_unban(client: AdminClient, args: argparse.Namespace) -> int:
    sha = require_sha(args.sha256)
    if not args.yes:
        raise ReviewError("Not unbanned: pass --yes to allow this ROM to be submitted again.")
    client.unban(sha)
    print(f"Lifted the ban on ROM {sha}.")
    return 0


def cmd_reports(client: AdminClient, args: argparse.Namespace) -> int:
    reports = client.reports()
    if not reports:
        print("No open reports.")
        return 0
    rows = [("ID", "RECEIVED (UTC)", "GAME", "REASON")]
    rows += [(one_line(r.get("id"), 22), fmt_time(r.get("receivedAt")), one_line(r.get("slug"), 48),
              one_line(r.get("reason"), 14)) for r in reports]
    print_table(rows)
    print(f"{plural(len(reports), 'open report')}.")
    return 0


def cmd_report(client: AdminClient, args: argparse.Namespace) -> int:
    rep = client.report(require_id(args.id, "report"))
    print(f"{'id':>9}  {rep.get('id')}")
    print(f"{'received':>9}  {rep.get('receivedAt')}")
    print(f"{'game':>9}  {rep.get('slug')}  (game.html?g={rep.get('slug')})")
    print(f"{'reason':>9}  {rep.get('reason')}")
    if rep.get("contactEmail"):
        print(f"{'contact':>9}  {rep['contactEmail']}  (private: never publish)")
    details = str(rep.get("details") or "")
    print(f"{'details':>9}  " + (details.replace("\n", "\n" + " " * 11) if details else "(none)"))
    return 0


def cmd_dismiss(client: AdminClient, args: argparse.Namespace) -> int:
    rep_id = require_id(args.id, "report")
    if not args.yes:
        raise ReviewError("Not dismissed: pass --yes to delete the report.")
    client.dismiss(rep_id)
    print(f"Dismissed and deleted report {rep_id}.")
    return 0


def kinds_text(item: Dict[str, Any]) -> str:
    kinds = item.get("kinds")
    return ", ".join(str(k) for k in kinds) if isinstance(kinds, list) and kinds else "-"


def cmd_feedback(client: AdminClient, args: argparse.Namespace) -> int:
    items = client.feedback()
    if not items:
        print("No feedback waiting.")
        return 0
    rows = [("ID", "RECEIVED (UTC)", "ABOUT", "DETAILS")]
    rows += [(one_line(i.get("id"), 22), fmt_time(i.get("receivedAt")), one_line(kinds_text(i), 26),
              one_line(i.get("details"), 60)) for i in items]
    print_table(rows)
    print(f"{len(items)} waiting.")
    return 0


def cmd_feedback_show(client: AdminClient, args: argparse.Namespace) -> int:
    item = client.feedback_item(require_id(args.id, "feedback"))
    context = item.get("context") if isinstance(item.get("context"), dict) else {}
    print(f"{'id':>10}  {item.get('id')}")
    print(f"{'received':>10}  {item.get('receivedAt')}")
    print(f"{'about':>10}  {kinds_text(item)}")
    if item.get("contactEmail"):
        print(f"{'contact':>10}  {item['contactEmail']}  (private: never publish)")
    for label, key in (("page", "page"), ("browser", "userAgent"), ("window", "viewport")):
        if context.get(key):
            print(f"{label:>10}  {context[key]}")
    if "standalone" in context:
        print(f"{'app':>10}  {'installed on the home screen' if context['standalone'] else 'in the browser'}")
    details = str(item.get("details") or "")
    print(f"{'details':>10}  " + details.replace("\n", "\n" + " " * 12))
    return 0


def cmd_feedback_done(client: AdminClient, args: argparse.Namespace) -> int:
    item_id = require_id(args.id, "feedback")
    if not args.yes:
        raise ReviewError("Not deleted: pass --yes to delete the feedback.")
    client.feedback_done(item_id)
    print(f"Marked done and deleted feedback {item_id}.")
    return 0


COMMANDS = {"list": cmd_list, "show": cmd_show, "fetch": cmd_fetch, "approve": cmd_approve,
            "reject": cmd_reject, "bans": cmd_bans, "ban": cmd_ban, "unban": cmd_unban,
            "reports": cmd_reports, "report": cmd_report, "dismiss": cmd_dismiss,
            "feedback": cmd_feedback, "feedback-show": cmd_feedback_show, "feedback-done": cmd_feedback_done}


def parse_args(argv: Optional[List[str]]) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Review pending Brew Retro submissions. The admin token is read only from "
        f"the environment variable {ADMIN_TOKEN_ENV}.",
    )
    parser.add_argument("--url", default=os.environ.get(URL_ENV),
                        help=f"site address, e.g. https://playbrewretro.com (default: env {URL_ENV})")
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
    p.add_argument("--updated-at", default=datetime.date.today().isoformat(),
                   help="for an update of a live game: the date it is updated, as YYYY-MM-DD (default: today)")
    p.add_argument("--as-new", action="store_true",
                   help="add an update as a new game instead (when the game it updates was removed)")
    p.add_argument("--keep-remote", action="store_true", help="do not delete the remote submission")
    p.add_argument("--dry-run", action="store_true", help="check everything and show the entry; change nothing")
    p = sub.add_parser("reject", help="delete a submission without adding it")
    p.add_argument("id")
    p.add_argument("--yes", action="store_true", help="confirm the deletion")
    p.add_argument("--ban", action="store_true", help="also ban the ROM so it cannot be submitted again")
    p.add_argument("--reason", help="why the ROM is banned (with --ban; at most 200 characters, owner-only)")
    sub.add_parser("bans", help="list banned ROMs")
    p = sub.add_parser("ban", help="ban a ROM by SHA-256 so it cannot be submitted")
    p.add_argument("sha256")
    p.add_argument("--reason", help="why (at most 200 characters, owner-only)")
    p = sub.add_parser("unban", help="lift a ROM ban")
    p.add_argument("sha256")
    p.add_argument("--yes", action="store_true", help="confirm")
    sub.add_parser("reports", help="list open reports about live games, oldest first")
    p = sub.add_parser("report", help="show one report, including the reporter's private email")
    p.add_argument("id")
    p = sub.add_parser("dismiss", help="delete a report once it is dealt with")
    p.add_argument("id")
    p.add_argument("--yes", action="store_true", help="confirm the deletion")
    sub.add_parser("feedback", help="list feedback about the site, oldest first")
    p = sub.add_parser("feedback-show", help="show one piece of feedback, including the sender's private email")
    p.add_argument("id")
    p = sub.add_parser("feedback-done", help="delete feedback once it is dealt with")
    p.add_argument("id")
    p.add_argument("--yes", action="store_true", help="confirm the deletion")
    return parser.parse_args(argv)


def main(argv: Optional[List[str]] = None) -> int:
    args = parse_args(argv)
    try:
        if not args.url:
            raise ReviewError(f"Set {URL_ENV} or pass --url (e.g. https://playbrewretro.com).")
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
