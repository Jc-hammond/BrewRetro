"""The upload rules: what POST /api/submissions accepts, and the pending record it stores.

Stricter than the catalog rules in validate.py (ROMs up to 2 MiB, covers up to 200 KB) and
covering the upload form's `meta` fields. Used by the local API (localapi.py) and again by
review.py when approving, so both apply exactly the same rules. The production copy of these
rules is validateMeta / validateRomBytes / validateCoverBytes in site/_worker.js.

    meta = check_meta(json_object)          # raises SubmissionError(code, message, field)
    info = check_rom(rom_bytes)             # raises SubmissionError("invalid_rom", ...)
    check_cover(png_bytes)                  # raises SubmissionError("invalid_cover", ...)
"""

import unicodedata
from typing import Any, Dict, Optional
from urllib.parse import urlsplit

import gbrom
from pngutil import PngError, png_size
from rules import (
    COVER_HEIGHT, COVER_WIDTH, EMAIL_MAX, EMAIL_RE, SUBMISSION_COVER_MAX, SUBMISSION_ROM_MAX,
    SUBMISSION_ROM_MIN, TAGS, URL_MAX,
)

# Characters JavaScript's String.prototype.trim() removes, so lengths agree with the browser.
_JS_WS = "\t\n\v\f\r              " \
         "    　﻿"


class SubmissionError(Exception):
    """A rejected submission. `code` and `field` match the HTTP API's error JSON."""

    def __init__(self, code: str, message: str, field: Optional[str] = None) -> None:
        super().__init__(message)
        self.code = code
        self.message = message
        self.field = field


def js_trim(s: str) -> str:
    return s.strip(_JS_WS)


def js_length(s: str) -> int:
    """Length in UTF-16 code units, like JavaScript's `.length`."""
    return len(s.encode("utf-16-le")) // 2


def _has_control(s: str, allow_newline: bool) -> bool:
    for ch in s:
        if ch == "\n" and allow_newline:
            continue
        if unicodedata.category(ch) == "Cc":
            return True
    return False


def _text(meta: Dict[str, Any], key: str, label: str, lo: int, hi: int,
          multiline: bool = False) -> Optional[str]:
    """Trimmed string, or None when optional (lo == 0) and missing/empty."""
    value = meta.get(key)
    if value is None and lo == 0:
        return None
    if not isinstance(value, str):
        if lo == 0:
            raise SubmissionError("invalid_field", f"{label} must be text.", key)
        raise SubmissionError("invalid_field", f"{label} is required.", key)
    value = js_trim(value)
    n = js_length(value)
    if n == 0:
        if lo == 0:
            return None
        raise SubmissionError("invalid_field", f"{label} is required.", key)
    if not lo <= n <= hi:
        raise SubmissionError("invalid_field", f"{label} must be at most {hi} characters (it has {n}).", key)
    if _has_control(value, multiline):
        what = "control characters other than line breaks" if multiline else "line breaks or control characters"
        raise SubmissionError("invalid_field", f"{label} must not contain {what}.", key)
    return value


def _url(meta: Dict[str, Any], key: str, label: str) -> Optional[str]:
    value = _text(meta, key, label, 0, URL_MAX)
    if value is None:
        return None
    ok = not any(c.isspace() for c in value)
    if ok:
        try:
            parts = urlsplit(value)
            ok = parts.scheme in ("http", "https") and bool(parts.hostname)
        except ValueError:
            ok = False
    if not ok:
        raise SubmissionError("invalid_field", f"{label} must be a link starting with http:// or https://.", key)
    return value


def check_meta(meta: Any) -> Dict[str, Any]:
    """Validate the `meta` object. Returns cleaned values; optional empties are omitted.

    Checks run in the order of the upload form's fields and the first failure is raised.
    """
    if not isinstance(meta, dict):
        raise SubmissionError("invalid_field", "The form details are missing or malformed.", "meta")
    out: Dict[str, Any] = {}
    out["title"] = _text(meta, "title", "Title", 1, 60)
    out["description"] = _text(meta, "description", "Description", 1, 280, multiline=True)
    out["creatorName"] = _text(meta, "creatorName", "Creator name", 1, 40)
    creator_url = _url(meta, "creatorUrl", "Creator link")
    if creator_url is not None:
        out["creatorUrl"] = creator_url

    tags = meta.get("tags")
    if not isinstance(tags, list) or not 1 <= len(tags) <= 3:
        raise SubmissionError("invalid_field", "Pick one to three tags.", "tags")
    for t in tags:
        if t not in TAGS:
            raise SubmissionError("invalid_field", f"Unknown tag {t!r}. Tags: {', '.join(TAGS)}.", "tags")
    if len(set(tags)) != len(tags):
        raise SubmissionError("invalid_field", "Each tag can only be picked once.", "tags")
    out["tags"] = list(tags)

    source_url = _url(meta, "sourceUrl", "Source link")
    if source_url is not None:
        out["sourceUrl"] = source_url
    license_ = _text(meta, "license", "License", 0, 40)
    if license_ is not None:
        out["license"] = license_
    concept = _text(meta, "concept", "Concept", 0, 600, multiline=True)
    if concept is not None:
        out["concept"] = concept

    verified = meta.get("verifiedOnChromatic")
    if not isinstance(verified, bool):
        raise SubmissionError("invalid_field", "Verified on Chromatic must be true or false.",
                              "verifiedOnChromatic")
    out["verifiedOnChromatic"] = verified

    email = _text(meta, "contactEmail", "Contact email", 1, EMAIL_MAX)
    if not EMAIL_RE.match(email or ""):
        raise SubmissionError("invalid_field", "Contact email must look like name@example.com.", "contactEmail")
    out["contactEmail"] = email

    if meta.get("confirmOriginal") is not True:
        raise SubmissionError("invalid_field", "Please confirm the game is original and yours to share.",
                              "confirmOriginal")
    return out


def check_rom(data: bytes) -> gbrom.RomInfo:
    """Apply the submission ROM rules. Returns the parsed info; raises invalid_rom with the rule broken."""
    n = len(data)
    if n == 0:
        raise SubmissionError("invalid_rom", "The ROM file is empty.", "rom")
    if not (n & (n - 1) == 0 and SUBMISSION_ROM_MIN <= n <= SUBMISSION_ROM_MAX):
        raise SubmissionError(
            "invalid_rom",
            f"The ROM is {n} bytes; it must be a power of two from 32 KiB to 2 MiB.", "rom")
    info = gbrom.parse_rom(data)
    by_code = {i.code: i.message for i in info.errors}
    for code, label in (
        ("rom_size_code", "size"), ("rom_size_mismatch", "size"), ("logo", "logo"),
        ("header_checksum", "checksum"), ("not_cgb", "cgb"),
    ):
        if code in by_code:
            raise SubmissionError("invalid_rom", f"ROM rejected: {by_code[code]}.", "rom")
    if info.errors:  # any other rule gbrom adds later
        raise SubmissionError("invalid_rom", f"ROM rejected: {info.errors[0].message}.", "rom")
    return info


def check_cover(data: bytes) -> None:
    if len(data) > SUBMISSION_COVER_MAX:
        raise SubmissionError(
            "invalid_cover", f"The cover is {len(data)} bytes; it must be at most 200 KB.", "cover")
    try:
        w, h = png_size(data)
    except PngError as e:
        raise SubmissionError("invalid_cover", f"The cover is not a valid PNG ({e}).", "cover")
    if (w, h) != (COVER_WIDTH, COVER_HEIGHT):
        raise SubmissionError(
            "invalid_cover", f"The cover must be {COVER_WIDTH}x{COVER_HEIGHT} pixels (it is {w}x{h}).", "cover")


def build_record(sub_id: str, received_at: str, meta: Dict[str, Any], info: gbrom.RomInfo,
                 cover_size: int) -> Dict[str, Any]:
    """The pending record, keys in the worker's order, optional fields omitted when empty."""
    creator: Dict[str, Any] = {"name": meta["creatorName"]}
    if "creatorUrl" in meta:
        creator["url"] = meta["creatorUrl"]
    record: Dict[str, Any] = {
        "id": sub_id,
        "receivedAt": received_at,
        "title": meta["title"],
        "description": meta["description"],
        "creator": creator,
        "tags": meta["tags"],
    }
    for k in ("sourceUrl", "license", "concept"):
        if k in meta:
            record[k] = meta[k]
    record["verifiedOnChromatic"] = meta["verifiedOnChromatic"]
    record["contactEmail"] = meta["contactEmail"]
    record["rom"] = {"sizeBytes": info.size_bytes, "sha256": info.sha256, "cgb": info.cgb,
                     "headerTitle": info.title}
    record["cover"] = {"sizeBytes": cover_size}
    return record


def summary(record: Dict[str, Any]) -> Dict[str, Any]:
    """The admin list item for a record."""
    rom = record.get("rom") or {}
    creator = record.get("creator") or {}
    return {
        "id": record.get("id"),
        "title": record.get("title"),
        "creatorName": creator.get("name"),
        "receivedAt": record.get("receivedAt"),
        "sizeBytes": rom.get("sizeBytes"),
        "sha256": rom.get("sha256"),
    }
