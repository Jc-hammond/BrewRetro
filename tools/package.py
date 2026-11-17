#!/usr/bin/env python3
"""Validate the site, then build what gets deployed to Cloudflare Pages.

    python3 tools/package.py --dir dist       # a folder: the build step Cloudflare runs on each push
    python3 tools/package.py                  # a zip (brew-retro-site.zip) for a manual upload
    python3 tools/package.py --output /tmp/site.zip --site-dir path/to/site

Both forms hold the same files at their root (index.html, games.json, and the Cloudflare files
_worker.js, _routes.json and _headers, which only work there), plus the files made here from the
catalog: a link-preview card for each game, cards/<slug>.png (tools/cards.py), and sitemap.xml
(tools/pagemeta.py). The zip
is written in sorted order with fixed timestamps, so the same site always gives the same zip;
the folder must not exist yet, or must be empty. Skipped: .DS_Store files, and
__pycache__ and dev/ folders (dev/ holds browser test helpers that tools/serve.py serves locally
but that are never deployed). It refuses to package when validation fails, or when anything
under the site folder looks like local data, a pending submission or a secret (.local, _pending,
.env*, record.json, *.sqlite3 / *.sqlite / *.db and their -journal / -wal / -shm files).
"""

import argparse
import json
import os
import shutil
import sys
import zipfile
from typing import List, Optional, Tuple, Union

from cards import card_path, game_card_for
from files import DEFAULT_SITE_DIR, DEFAULT_ZIP, atomic_output, is_same_or_inside
from pagemeta import SITEMAP, sitemap_xml
from validate import format_report, validate_catalog

SKIP_FILES = {".DS_Store"}
SKIP_DIRS = {"__pycache__", "dev"}
LOCAL_DATA_DIRS = {".local", "_pending"}
WORKER = "_worker.js"
# Files Cloudflare Pages reads only at the root of the deployment: the worker, which paths run
# it, and the static files' headers.
ROOT_FILES = (WORKER, "_routes.json", "_headers")
DATABASE_SUFFIXES = (".sqlite3", ".sqlite", ".db")
DATABASE_SIDE_FILES = ("-journal", "-wal", "-shm")
ZIP_TIME = (1980, 1, 1, 0, 0, 0)
# The folder the generated cards go in; nothing under site/ may use it.
CARDS_DIR = "cards/"

# A file to deploy: (its name in the output, then a path to copy or the bytes made here).
Entry = Tuple[str, Union[str, bytes]]


class PackageError(Exception):
    """Packaging was refused; the message says why."""


def forbidden_reason(rel: str) -> Optional[str]:
    """Why a site-relative path must never be deployed, or None."""
    for part in rel.split("/"):
        if part in LOCAL_DATA_DIRS:
            return "looks like local data (pending submissions or the stats database)"
        if part.startswith(".env"):
            return "looks like an environment/secret file"
    name = rel.split("/")[-1]
    if name == "record.json":
        return "looks like a pending submission record (it may hold a private email)"
    base = name.lower()
    for side in DATABASE_SIDE_FILES:
        if base.endswith(side):
            base = base[: -len(side)]
            break
    if base.endswith(DATABASE_SUFFIXES):
        return "looks like a local database (play counts and likes stay out of the site)"
    return None


def skipped_dir(rel_dir: str, name: str) -> bool:
    """Folders left out of the zip without complaint. site/games/dev/ would be a game called
    "dev", so it is kept."""
    return name in SKIP_DIRS and not (name == "dev" and rel_dir == "games/")


def collect(site_dir: str) -> List[Tuple[str, str]]:
    """Sorted (zip name, absolute path) pairs. Raises PackageError for forbidden files."""
    root = os.path.realpath(site_dir)
    out: List[Tuple[str, str]] = []
    problems: List[str] = []
    for dirpath, dirnames, filenames in os.walk(root):
        rel_dir = os.path.relpath(dirpath, root).replace(os.sep, "/")
        rel_dir = "" if rel_dir == "." else rel_dir + "/"
        keep = []
        for d in sorted(dirnames):
            if skipped_dir(rel_dir, d):
                continue
            reason = forbidden_reason(rel_dir + d)
            if reason:
                problems.append(f"site/{rel_dir}{d}/ {reason}")
                continue
            keep.append(d)
        dirnames[:] = keep
        for name in filenames:
            if name in SKIP_FILES:
                continue
            rel = rel_dir + name
            full = os.path.join(dirpath, name)
            reason = forbidden_reason(rel)
            if reason:
                problems.append(f"site/{rel} {reason}")
                continue
            real = os.path.realpath(full)
            if not real.startswith(root + os.sep) or not os.path.isfile(real):
                problems.append(f"site/{rel} is a link to something outside the site folder")
                continue
            out.append((rel, full))
    if problems:
        raise PackageError("Refusing to package:\n" + "\n".join(f"  - {p}" for p in sorted(problems)))
    out.sort(key=lambda t: t[0])
    return out


def generated(site_dir: str) -> List[Tuple[str, bytes]]:
    """The files made from the catalog (already validated): each game's link-preview card and
    the sitemap. Made on every build, so a game published from the admin page (a commit, which
    starts a build) gets its card and its sitemap line with no extra step."""
    with open(os.path.join(site_dir, "games.json"), encoding="utf-8") as f:
        games = json.load(f)["games"]
    out = [(card_path(g["slug"]), game_card_for(site_dir, g)) for g in games]
    out.append((SITEMAP, sitemap_xml(games).encode("utf-8")))
    return out


def entry_bytes(source: Union[str, bytes]) -> bytes:
    if isinstance(source, bytes):
        return source
    with open(source, "rb") as f:
        return f.read()


def write_zip(files: List[Entry], output: str) -> int:
    with atomic_output(output, mode=0o644) as tmp:
        with zipfile.ZipFile(tmp, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=9) as z:
            for name, source in files:
                info = zipfile.ZipInfo(name, date_time=ZIP_TIME)
                info.compress_type = zipfile.ZIP_DEFLATED
                info.external_attr = 0o644 << 16
                z.writestr(info, entry_bytes(source))
    return os.path.getsize(output)


def write_dir(files: List[Entry], out_dir: str) -> int:
    """Write the files into out_dir, which must be missing or empty. Returns the bytes written."""
    if os.path.exists(out_dir) and (not os.path.isdir(out_dir) or os.listdir(out_dir)):
        raise PackageError(f"{out_dir} already exists and is not an empty folder; remove it first.")
    total = 0
    for name, source in files:
        target = os.path.join(out_dir, *name.split("/"))
        os.makedirs(os.path.dirname(target), exist_ok=True)
        if isinstance(source, bytes):
            with open(target, "wb") as f:
                f.write(source)
        else:
            shutil.copyfile(source, target)
        total += os.path.getsize(target)
    return total


def checked_files(site_dir: str, output: str) -> List[Entry]:
    """Validate the site and list what to deploy, the generated files included, sorted by name.
    output is where the result will be written."""
    if not os.path.isdir(site_dir):
        raise PackageError(f"No such folder: {site_dir}")
    if is_same_or_inside(output, site_dir):
        raise PackageError("The output must be written outside the site folder.")
    report = validate_catalog(site_dir)
    if not report["ok"]:
        raise PackageError("Validation failed, not packaging:\n" + format_report(report))
    files: List[Entry] = list(collect(site_dir))
    names = [n for n, _ in files]
    for name in ROOT_FILES:
        if os.path.isfile(os.path.join(site_dir, name)) and name not in names:
            raise PackageError(f"{name} exists but would not be at the root of the output.")
    clashes = [n for n in names if n == SITEMAP or n.startswith(CARDS_DIR)]
    if clashes:
        raise PackageError("Refusing to package: these are made at build time, so the site folder must not hold them:\n"
                           + "\n".join(f"  - site/{n}" for n in clashes))
    files += generated(site_dir)
    files.sort(key=lambda t: t[0])
    return files


def build_dir(site_dir: str, out_dir: str) -> Tuple[int, int]:
    """Validate and write the deployable folder. Returns (file count, total bytes)."""
    files = checked_files(site_dir, out_dir)
    return len(files), write_dir(files, out_dir)


def package(site_dir: str, output: str) -> Tuple[int, int]:
    """Validate and write the zip. Returns (file count, zip size in bytes)."""
    files = checked_files(site_dir, output)
    size = write_zip(files, output)
    with zipfile.ZipFile(output) as z:
        written = z.namelist()
    for name in ROOT_FILES:
        if os.path.isfile(os.path.join(site_dir, name)) and name not in written:
            raise PackageError(f"{name} is missing from the root of {output}.")
    return len(written), size


def parse_args(argv: Optional[List[str]]) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Validate the site and build what is deployed to Cloudflare Pages: a zip for a "
                    "manual upload, or with --dir a folder for the automatic build.")
    parser.add_argument("--site-dir", default=DEFAULT_SITE_DIR,
                        help="site folder to package (default: the site/ folder next to tools/)")
    parser.add_argument("--output", default=DEFAULT_ZIP,
                        help="zip to write (default: brew-retro-site.zip at the project root)")
    parser.add_argument("--dir", dest="out_dir", metavar="DIR",
                        help="write a folder instead of a zip (it must not exist yet, or be empty)")
    return parser.parse_args(argv)


def main(argv: Optional[List[str]] = None) -> int:
    args = parse_args(argv)
    target = args.out_dir or args.output
    try:
        if args.out_dir:
            count, size = build_dir(args.site_dir, args.out_dir)
        else:
            count, size = package(args.site_dir, args.output)
    except PackageError as e:
        print(str(e), file=sys.stderr)
        return 1
    except OSError as e:
        print(f"Could not write {target}: {e}", file=sys.stderr)
        return 1
    has_worker = os.path.isfile(os.path.join(args.site_dir, WORKER))
    print(f"Wrote {target}: {count} files, {size / 1024:.1f} KB"
          + (f" (includes {WORKER})" if has_worker else ""))
    if not args.out_dir:
        print("For a manual deploy: Cloudflare Pages dashboard > your project > Create deployment > drag the zip in.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
