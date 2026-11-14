#!/usr/bin/env python3
"""Validate the site, then zip it for a Cloudflare Pages drag-and-drop deployment.

    python3 tools/package.py                  # writes chromatic-hub-site.zip at the project root
    python3 tools/package.py --output /tmp/site.zip --site-dir path/to/site

Files sit at the root of the zip (index.html, games.json, _worker.js, ...), in sorted order with
fixed timestamps, so the same site always gives the same zip. Skipped: .DS_Store files, and
__pycache__ and dev/ folders (dev/ holds browser test helpers that tools/serve.py serves locally
but that are never deployed). It refuses to package when validation fails, or when anything
under the site folder looks like local data, a pending submission or a secret (.local, _pending,
.env*, record.json, *.sqlite3 / *.sqlite / *.db and their -journal / -wal / -shm files).
"""

import argparse
import os
import sys
import zipfile
from typing import List, Optional, Tuple

from files import DEFAULT_SITE_DIR, DEFAULT_ZIP, atomic_output, is_same_or_inside
from validate import format_report, validate_catalog

SKIP_FILES = {".DS_Store"}
SKIP_DIRS = {"__pycache__", "dev"}
LOCAL_DATA_DIRS = {".local", "_pending"}
WORKER = "_worker.js"
DATABASE_SUFFIXES = (".sqlite3", ".sqlite", ".db")
DATABASE_SIDE_FILES = ("-journal", "-wal", "-shm")
ZIP_TIME = (1980, 1, 1, 0, 0, 0)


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


def write_zip(files: List[Tuple[str, str]], output: str) -> int:
    with atomic_output(output, mode=0o644) as tmp:
        with zipfile.ZipFile(tmp, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=9) as z:
            for name, full in files:
                info = zipfile.ZipInfo(name, date_time=ZIP_TIME)
                info.compress_type = zipfile.ZIP_DEFLATED
                info.external_attr = 0o644 << 16
                with open(full, "rb") as f:
                    z.writestr(info, f.read())
    return os.path.getsize(output)


def package(site_dir: str, output: str) -> Tuple[int, int]:
    """Validate and write the zip. Returns (file count, zip size in bytes)."""
    if not os.path.isdir(site_dir):
        raise PackageError(f"No such folder: {site_dir}")
    if is_same_or_inside(output, site_dir):
        raise PackageError("The zip must be written outside the site folder.")
    report = validate_catalog(site_dir)
    if not report["ok"]:
        raise PackageError("Validation failed, not packaging:\n" + format_report(report))
    files = collect(site_dir)
    names = [n for n, _ in files]
    if os.path.isfile(os.path.join(site_dir, WORKER)) and WORKER not in names:
        raise PackageError(f"{WORKER} exists but would not be at the root of the zip.")
    size = write_zip(files, output)
    with zipfile.ZipFile(output) as z:
        written = z.namelist()
    if os.path.isfile(os.path.join(site_dir, WORKER)) and WORKER not in written:
        raise PackageError(f"{WORKER} is missing from the root of {output}.")
    return len(written), size


def parse_args(argv: Optional[List[str]]) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Validate the site and zip it (files at the zip root) for a Cloudflare Pages upload.")
    parser.add_argument("--site-dir", default=DEFAULT_SITE_DIR,
                        help="site folder to package (default: the site/ folder next to tools/)")
    parser.add_argument("--output", default=DEFAULT_ZIP,
                        help="zip to write (default: chromatic-hub-site.zip at the project root)")
    return parser.parse_args(argv)


def main(argv: Optional[List[str]] = None) -> int:
    args = parse_args(argv)
    try:
        count, size = package(args.site_dir, args.output)
    except PackageError as e:
        print(str(e), file=sys.stderr)
        return 1
    except OSError as e:
        print(f"Could not write the zip: {e}", file=sys.stderr)
        return 1
    has_worker = os.path.isfile(os.path.join(args.site_dir, WORKER))
    print(f"Wrote {args.output}: {count} files, {size / 1024:.1f} KB"
          + (f" (includes {WORKER})" if has_worker else ""))
    print("Upload it in the Cloudflare Pages dashboard: your project > Create deployment > drag the zip in.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
