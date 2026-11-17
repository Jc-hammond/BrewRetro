#!/usr/bin/env python3
"""Validate site/games.json and the ROMs and covers it points to against the catalog rules.

    python3 tools/validate.py              # human-readable report
    python3 tools/validate.py --json       # machine-readable report
    python3 tools/validate.py --site-dir path/to/site

Exit status: 0 when there are no errors (warnings are allowed), 1 otherwise.
"""

import argparse
import datetime
import json
import os
import re
import sys
from typing import Any, Dict, List, Optional, Set, Tuple
from urllib.parse import urlsplit

import gbrom
from catalog import CATALOG_NAME
from files import DEFAULT_SITE_DIR
from pngutil import PngError, png_size
from rules import CONTROLS_MAX, COVER_HEIGHT, COVER_WIDTH, SLUG_MAX, SLUG_RE, TAGS

SHA256_RE = re.compile(r"^[0-9a-f]{64}$")
DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
REQUIRED_KEYS = (
    "slug", "title", "description", "creator", "tags", "addedAt", "rom", "cover",
    "verifiedOnChromatic",
)
OPTIONAL_KEYS = ("sourceUrl", "license", "concept", "controls", "updatedAt")
ROM_KEYS = ("path", "sizeBytes", "sha256", "cgb")
CGB_VALUES = ("only", "enhanced")
# Files directly inside site/games/ with these suffixes are notices, not game files.
NOTICE_SUFFIXES = (".txt", ".md")
IGNORED_NAMES = {".DS_Store"}

Problems = Tuple[List[str], List[str]]  # (errors, warnings)


def is_http_url(value: Any) -> bool:
    if not isinstance(value, str) or not value or any(c.isspace() for c in value):
        return False
    parts = urlsplit(value)
    return parts.scheme in ("http", "https") and bool(parts.netloc)


def _check_text(errors: List[str], name: str, value: Any, lo: int, hi: int) -> None:
    if not isinstance(value, str):
        errors.append(f"{name} must be a string")
    elif not lo <= len(value) <= hi:
        errors.append(f"{name} must be {lo}-{hi} characters (has {len(value)})")
    elif not value.strip():
        errors.append(f"{name} must not be blank")


def is_real_date(value: Any) -> bool:
    """A real date as YYYY-MM-DD."""
    if not isinstance(value, str) or not DATE_RE.match(value):
        return False
    try:
        datetime.date.fromisoformat(value)
    except ValueError:
        return False
    return True


def check_rel_path(value: Any, name: str) -> Optional[str]:
    """Return an error message if `value` is not a safe relative path inside site/."""
    if not isinstance(value, str) or not value:
        return f"{name} must be a non-empty string"
    if value.startswith("/") or "\\" in value or re.match(r"^[A-Za-z]:", value):
        return f"{name} must be a relative path inside site/ (got {value!r})"
    if "://" in value or value.startswith("//"):
        return f"{name} must be a relative path, not a URL (got {value!r})"
    parts = value.split("/")
    if any(p in ("", ".", "..") for p in parts):
        return f"{name} must not contain '..', '.' or empty segments (got {value!r})"
    return None


def validate_fields(entry: Any) -> Problems:
    """Check one catalog entry's fields (no file access)."""
    errors: List[str] = []
    warnings: List[str] = []
    if not isinstance(entry, dict):
        return ["entry must be a JSON object"], warnings

    for key in REQUIRED_KEYS:
        if key not in entry:
            errors.append(f"missing required field {key!r}")
    for key in entry:
        if key not in REQUIRED_KEYS and key not in OPTIONAL_KEYS:
            warnings.append(f"unknown field {key!r} (readers ignore it)")

    slug = entry.get("slug")
    if "slug" in entry:
        if not isinstance(slug, str) or not SLUG_RE.match(slug):
            errors.append(f"slug {slug!r} must match ^[a-z0-9]+(-[a-z0-9]+)*$")
        elif len(slug) > SLUG_MAX:
            errors.append(f"slug must be at most {SLUG_MAX} characters (has {len(slug)})")

    if "title" in entry:
        _check_text(errors, "title", entry["title"], 1, 60)
    if "description" in entry:
        _check_text(errors, "description", entry["description"], 1, 280)
        d = entry["description"]
        if isinstance(d, str) and re.search(r"<[A-Za-z/!]", d):
            warnings.append("description looks like it contains HTML; it is shown as plain text")

    if "creator" in entry:
        c = entry["creator"]
        if not isinstance(c, dict):
            errors.append("creator must be an object with a name")
        else:
            name = c.get("name")
            if not isinstance(name, str) or not name.strip():
                errors.append("creator.name must be a non-empty string")
            if "url" in c and not is_http_url(c["url"]):
                errors.append(f"creator.url must be an http(s) URL (got {c['url']!r})")
            for k in c:
                if k not in ("name", "url"):
                    warnings.append(f"unknown field 'creator.{k}' (readers ignore it)")

    if "tags" in entry:
        t = entry["tags"]
        if not isinstance(t, list) or not 1 <= len(t) <= 3:
            errors.append("tags must be a list of 1-3 tags")
        else:
            for tag in t:
                if tag not in TAGS:
                    errors.append(f"unknown tag {tag!r}; allowed: {', '.join(TAGS)}")
            if len(set(map(str, t))) != len(t):
                errors.append("tags must not repeat")

    added_ok = "addedAt" in entry and is_real_date(entry["addedAt"])
    if "addedAt" in entry and not added_ok:
        errors.append(f"addedAt must be a real date as YYYY-MM-DD (got {entry['addedAt']!r})")
    if "updatedAt" in entry:
        u = entry["updatedAt"]
        if not is_real_date(u):
            errors.append(f"updatedAt must be a real date as YYYY-MM-DD (got {u!r})")
        elif added_ok and u < entry["addedAt"]:
            errors.append(f"updatedAt ({u}) must not be earlier than addedAt ({entry['addedAt']})")

    if "rom" in entry:
        rom = entry["rom"]
        if not isinstance(rom, dict):
            errors.append("rom must be an object")
        else:
            for k in ROM_KEYS:
                if k not in rom:
                    errors.append(f"missing required field 'rom.{k}'")
            for k in rom:
                if k not in ROM_KEYS:
                    warnings.append(f"unknown field 'rom.{k}' (readers ignore it)")
            if "path" in rom:
                msg = check_rel_path(rom["path"], "rom.path")
                if msg:
                    errors.append(msg)
                elif isinstance(slug, str) and rom["path"] != f"games/{slug}/{slug}.gbc":
                    errors.append(f"rom.path must be games/{slug}/{slug}.gbc (got {rom['path']!r})")
            if "sizeBytes" in rom:
                s = rom["sizeBytes"]
                if not isinstance(s, int) or isinstance(s, bool) or s <= 0:
                    errors.append("rom.sizeBytes must be a positive integer")
            if "sha256" in rom and not (isinstance(rom["sha256"], str) and SHA256_RE.match(rom["sha256"])):
                errors.append("rom.sha256 must be 64 lowercase hex characters")
            if "cgb" in rom and rom["cgb"] not in CGB_VALUES:
                errors.append(f"rom.cgb must be 'only' or 'enhanced' (got {rom['cgb']!r})")

    if "cover" in entry:
        msg = check_rel_path(entry["cover"], "cover")
        if msg:
            errors.append(msg)
        elif isinstance(slug, str) and entry["cover"] != f"games/{slug}/cover.png":
            warnings.append(f"cover is not at games/{slug}/cover.png; remove_game.py will not delete it")

    if "sourceUrl" in entry and not is_http_url(entry["sourceUrl"]):
        errors.append(f"sourceUrl must be an http(s) URL (got {entry['sourceUrl']!r})")
    if "license" in entry:
        _check_text(errors, "license", entry["license"], 1, 40)
    if "concept" in entry:
        _check_text(errors, "concept", entry["concept"], 1, 600)
    if "controls" in entry:
        _check_text(errors, "controls", entry["controls"], 1, CONTROLS_MAX)
        if isinstance(entry["controls"], str) and any(c in entry["controls"] for c in "\r\n\t"):
            errors.append("controls must be one line of plain text")
    if "verifiedOnChromatic" in entry and not isinstance(entry["verifiedOnChromatic"], bool):
        errors.append("verifiedOnChromatic must be true or false")

    return errors, warnings


def resolve_in_site(site_dir: str, rel: str) -> Optional[str]:
    """Absolute path for `rel` if it stays inside site_dir after resolving symlinks."""
    root = os.path.realpath(site_dir)
    full = os.path.realpath(os.path.join(root, *rel.split("/")))
    if full != root and full.startswith(root + os.sep):
        return full
    return None


def check_cover_bytes(data: bytes) -> Optional[str]:
    try:
        w, h = png_size(data)
    except PngError as e:
        return f"cover is not a valid PNG: {e}"
    if (w, h) != (COVER_WIDTH, COVER_HEIGHT):
        return f"cover must be {COVER_WIDTH}x{COVER_HEIGHT} pixels (is {w}x{h})"
    return None


def validate_files(entry: Dict[str, Any], site_dir: str) -> Tuple[List[str], List[str], Optional[str]]:
    """Check the ROM and cover on disk. Returns (errors, warnings, actual ROM sha256 or None)."""
    errors: List[str] = []
    warnings: List[str] = []
    actual_sha: Optional[str] = None

    rom = entry.get("rom") if isinstance(entry.get("rom"), dict) else {}
    rel = rom.get("path")
    if isinstance(rel, str) and check_rel_path(rel, "rom.path") is None:
        full = resolve_in_site(site_dir, rel)
        if full is None:
            errors.append(f"rom.path {rel!r} resolves outside site/")
        elif not os.path.isfile(full):
            errors.append(f"ROM file not found: site/{rel}")
        else:
            with open(full, "rb") as f:
                data = f.read()
            info = gbrom.parse_rom(data, filename=full)
            actual_sha = info.sha256
            for i in info.errors:
                errors.append(f"ROM rejected: {i.message}")
            for i in info.warnings:
                warnings.append(f"ROM: {i.message}")
            if rom.get("sizeBytes") != info.size_bytes:
                errors.append(f"rom.sizeBytes is {rom.get('sizeBytes')!r} but the file is {info.size_bytes} bytes")
            if rom.get("sha256") != info.sha256:
                errors.append(f"rom.sha256 does not match the file (file is {info.sha256})")
            if info.cgb is not None and rom.get("cgb") != info.cgb:
                errors.append(f"rom.cgb is {rom.get('cgb')!r} but the ROM header says {info.cgb!r}")

    cover = entry.get("cover")
    if isinstance(cover, str) and check_rel_path(cover, "cover") is None:
        full = resolve_in_site(site_dir, cover)
        if full is None:
            errors.append(f"cover {cover!r} resolves outside site/")
        elif not os.path.isfile(full):
            errors.append(f"cover file not found: site/{cover}")
        else:
            with open(full, "rb") as f:
                msg = check_cover_bytes(f.read())
            if msg:
                errors.append(msg)

    return errors, warnings, actual_sha


def unreferenced_files(site_dir: str, referenced: Set[str]) -> List[str]:
    """Files under site/games/ (as site-relative paths) that no entry points to."""
    games_dir = os.path.join(site_dir, "games")
    found: List[str] = []
    if not os.path.isdir(games_dir):
        return found
    for root, dirs, files in os.walk(games_dir):
        dirs.sort()
        for name in sorted(files):
            if name in IGNORED_NAMES:
                continue
            full = os.path.join(root, name)
            rel = os.path.relpath(full, site_dir).replace(os.sep, "/")
            if root == games_dir and name.lower().endswith(NOTICE_SUFFIXES):
                continue
            if rel not in referenced:
                found.append(rel)
    return found


def validate_catalog(site_dir: str) -> Dict[str, Any]:
    """Validate everything. Returns a report dict with "ok", "catalog" and "games"."""
    report: Dict[str, Any] = {
        "ok": False,
        "siteDir": site_dir,
        "catalog": {"errors": [], "warnings": []},
        "games": [],
    }
    cat_err: List[str] = report["catalog"]["errors"]
    cat_warn: List[str] = report["catalog"]["warnings"]

    path = os.path.join(site_dir, CATALOG_NAME)
    try:
        with open(path, "r", encoding="utf-8") as f:
            data = json.load(f)
    except FileNotFoundError:
        cat_err.append(f"{path} not found")
        return report
    except (OSError, UnicodeDecodeError, json.JSONDecodeError) as e:
        cat_err.append(f"{path} is not valid JSON: {e}")
        return report

    if not isinstance(data, dict):
        cat_err.append("top level must be a JSON object")
        return report
    if data.get("version") != 1:
        cat_err.append(f"version must be 1 (got {data.get('version')!r})")
    for k in data:
        if k not in ("version", "games"):
            cat_warn.append(f"unknown top-level field {k!r} (readers ignore it)")
    games = data.get("games")
    if not isinstance(games, list):
        cat_err.append('"games" must be an array')
        return report

    seen_slugs: Dict[str, int] = {}
    seen_shas: Dict[str, str] = {}
    referenced: Set[str] = set()
    for idx, entry in enumerate(games):
        slug = entry.get("slug") if isinstance(entry, dict) else None
        label = slug if isinstance(slug, str) and slug else f"#{idx}"
        errors, warnings = validate_fields(entry)
        if isinstance(entry, dict):
            if isinstance(slug, str):
                if slug in seen_slugs:
                    errors.append(f"duplicate slug {slug!r} (also entry #{seen_slugs[slug]})")
                else:
                    seen_slugs[slug] = idx
            ferr, fwarn, actual_sha = validate_files(entry, site_dir)
            errors += ferr
            warnings += fwarn
            rom = entry.get("rom") if isinstance(entry.get("rom"), dict) else {}
            shas = {s for s in (rom.get("sha256"), actual_sha) if isinstance(s, str)}
            for s in sorted(shas):
                if s in seen_shas and seen_shas[s] != label:
                    errors.append(f"same ROM (sha256 {s[:12]}…) as {seen_shas[s]!r}")
                    break
            for s in shas:
                seen_shas.setdefault(s, label)
            for rel in (rom.get("path"), entry.get("cover")):
                if isinstance(rel, str):
                    referenced.add(rel)
        report["games"].append({"index": idx, "slug": label, "errors": errors, "warnings": warnings})

    for rel in unreferenced_files(site_dir, referenced):
        cat_warn.append(f"site/{rel} is not referenced by any catalog entry")

    report["ok"] = not cat_err and all(not g["errors"] for g in report["games"])
    return report


def format_report(report: Dict[str, Any]) -> str:
    lines: List[str] = []
    for g in report["games"]:
        mark = "ok  " if not g["errors"] else "FAIL"
        lines.append(f"{mark} {g['slug']}")
        lines += [f"     error: {m}" for m in g["errors"]]
        lines += [f"     warning: {m}" for m in g["warnings"]]
    if report["catalog"]["errors"] or report["catalog"]["warnings"]:
        lines.append("catalog")
        lines += [f"     error: {m}" for m in report["catalog"]["errors"]]
        lines += [f"     warning: {m}" for m in report["catalog"]["warnings"]]
    n_err = len(report["catalog"]["errors"]) + sum(len(g["errors"]) for g in report["games"])
    n_warn = len(report["catalog"]["warnings"]) + sum(len(g["warnings"]) for g in report["games"])
    verdict = "PASSED" if report["ok"] else "FAILED"
    lines.append(f"{verdict}: {len(report['games'])} games, {n_err} errors, {n_warn} warnings")
    return "\n".join(lines)


def parse_args(argv: Optional[List[str]]) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Check site/games.json and every ROM and cover it references against the "
        "Brew Retro catalog rules. Exits 1 if anything is wrong.",
    )
    parser.add_argument("--site-dir", default=DEFAULT_SITE_DIR,
                        help="site folder to check (default: the site/ folder next to tools/)")
    parser.add_argument("--json", action="store_true", help="print the report as JSON")
    return parser.parse_args(argv)


def main(argv: Optional[List[str]] = None) -> int:
    args = parse_args(argv)
    report = validate_catalog(args.site_dir)
    if args.json:
        print(json.dumps(report, indent=2, ensure_ascii=False))
    else:
        print(format_report(report))
    return 0 if report["ok"] else 1


if __name__ == "__main__":
    sys.exit(main())
