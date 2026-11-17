"""The upload rules: what POST /api/submissions accepts, and the pending record it stores.

Stricter than the catalog rules in validate.py (ROMs up to 2 MiB, covers up to 200 KB) and
covering the upload form's `meta` fields. Used by the local API (localapi.py) and again by
review.py when approving, so both apply exactly the same rules. The production copy of these
rules is validateMeta / validateRomBytes / validateCoverBytes in site/_worker.js.

    meta = check_meta(json_object, words)   # raises SubmissionError(code, message, field)
    info = check_rom(rom_bytes)             # raises SubmissionError("invalid_rom", ...)
    flags = meta["flags"] + check_rom_title(info.title, words)   # content_rejected for the ROM title
    check_cover(png_bytes)                  # raises SubmissionError("invalid_cover", ...)

`words` is a moderation.WordFilter (the worker's word lists). Without it the blocked-word rule
and the language/commercial flags are skipped; review.py re-checks approvals that way, after a
person has read the text.
"""

import unicodedata
from typing import Any, Dict, List, Optional
from urllib.parse import urlsplit

import gbrom
from moderation import WordFilter, commercial_note, contact_note, has_hidden_chars, language_note, link_note, tokens
from pngutil import PngError, png_size
from rules import (
    CONTROLS_MAX, COVER_HEIGHT, COVER_WIDTH, EMAIL_MAX, EMAIL_RE, SUBMISSION_COVER_MAX, SUBMISSION_ROM_MAX,
    SUBMISSION_ROM_MIN, TAGS, URL_MAX, is_valid_slug,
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


ROM_TITLE_REJECTED = "This ROM's built-in title contains language we can't list."


def clean_text(meta: Dict[str, Any], key: str, label: str, lo: int, hi: int,
          multiline: bool = False, visible: bool = False) -> Optional[str]:
    """NFC-normalised, trimmed string, or None when optional (lo == 0) and missing/empty.

    `visible` applies rule 1a (no invisible or unusual characters) to free text.
    """
    value = meta.get(key)
    if value is None and lo == 0:
        return None
    if not isinstance(value, str):
        if lo == 0:
            raise SubmissionError("invalid_field", f"{label} must be text.", key)
        raise SubmissionError("invalid_field", f"{label} is required.", key)
    value = js_trim(unicodedata.normalize("NFC", value))
    n = js_length(value)
    if n == 0:
        if lo == 0:
            return None
        raise SubmissionError("invalid_field", f"{label} is required.", key)
    if _has_control(value, multiline):
        raise SubmissionError("invalid_field", f"{label} contains control characters; only plain line breaks are allowed."
                              if multiline else f"{label} contains control characters or line breaks.", key)
    if not lo <= n <= hi:
        raise SubmissionError("invalid_field", f"{label} must be at most {hi} characters.", key)
    if visible and has_hidden_chars(value):
        raise SubmissionError("invalid_field", f"{label} contains invisible or unusual characters. Please retype it.", key)
    return value


def _url(meta: Dict[str, Any], key: str, label: str) -> Optional[str]:
    value = clean_text(meta, key, label, 0, URL_MAX)
    if value is None:
        return None
    ok = not any(c.isspace() for c in value)
    credentials = False
    if ok:
        try:
            parts = urlsplit(value)
            ok = parts.scheme == "https" and bool(parts.hostname)
            credentials = parts.username is not None or parts.password is not None
        except ValueError:
            ok = False
    if not ok:
        raise SubmissionError("invalid_field", f"{label} must be an https:// link.", key)
    if credentials:
        raise SubmissionError("invalid_field", f"{label} must not contain a user name or password.", key)
    return value


def _screen(value: str, field: str, reject_message: str, words: Optional[WordFilter],
            commercial: bool = False, contact: bool = False) -> List[Dict[str, str]]:
    """content_rejected (never echoing the text) on a blocked term; otherwise the field's flags."""
    flags: List[Dict[str, str]] = []
    if words is not None:
        toks = tokens(value, words.allowed)
        if words.blocked.find(toks) is not None:
            raise SubmissionError("content_rejected", reject_message, field)
        crude = words.flagged.find(toks)
        if crude is not None:
            flags.append({"type": "language", "field": field, "note": language_note(crude)})
        name = words.commercial.find(toks) if commercial else None
        if name is not None:
            flags.append({"type": "commercial_title", "field": field, "note": commercial_note(name)})
    reach = contact_note(value) if contact else None
    if reach is not None:
        flags.append({"type": "contact_info", "field": field, "note": reach})
    return flags


def _reworded(label: str) -> str:
    return f"Please choose different wording for the {label}."


def _link_flags(field: str, url: str) -> List[Dict[str, str]]:
    note = link_note(url)
    return [] if note is None else [{"type": "link", "field": field, "note": note}]


def check_meta(meta: Any, words: Optional[WordFilter] = None) -> Dict[str, Any]:
    """Validate the `meta` object. Returns cleaned values (optional empties omitted) plus
    "flags", the review flags in field order.

    Checks run in the order of the upload form's fields and the first failure is raised.
    """
    if not isinstance(meta, dict):
        raise SubmissionError("invalid_field", "The form details are missing or malformed.", "meta")
    out: Dict[str, Any] = {}
    flags: List[Dict[str, str]] = []
    # A new version of a live game: its URL name. Only the shape is checked here; the API checks
    # that the game is in the live catalog, and publishing checks it again.
    updates = meta.get("updates")
    if updates is not None and updates != "":
        if not is_valid_slug(updates):
            raise SubmissionError("invalid_field", "Pick the game this is a new version of from the list.", "updates")
        out["updates"] = updates
    out["title"] = clean_text(meta, "title", "Title", 1, 60, visible=True)
    flags += _screen(out["title"], "title", _reworded("title"), words, commercial=True)
    out["description"] = clean_text(meta, "description", "Description", 1, 280, multiline=True, visible=True)
    flags += _screen(out["description"], "description", _reworded("description"), words, contact=True)
    # One plain line on the buttons, shown under the player: the description's rules, on one line.
    controls = clean_text(meta, "controls", "How to play", 0, CONTROLS_MAX, visible=True)
    if controls is not None:
        out["controls"] = controls
        flags += _screen(controls, "controls", _reworded("how-to-play line"), words, contact=True)
    out["creatorName"] = clean_text(meta, "creatorName", "Creator name", 1, 40, visible=True)
    flags += _screen(out["creatorName"], "creatorName", _reworded("creator name"), words)
    creator_url = _url(meta, "creatorUrl", "Creator link")
    if creator_url is not None:
        out["creatorUrl"] = creator_url
        flags += _link_flags("creatorUrl", creator_url)

    raw_tags = meta.get("tags")
    if not isinstance(raw_tags, list):
        raise SubmissionError("invalid_field", "Pick 1 to 3 tags.", "tags")
    tags: List[str] = []
    for t in raw_tags:
        if not isinstance(t, str):
            raise SubmissionError("invalid_field", "Tags must be text.", "tags")
        tag = js_trim(unicodedata.normalize("NFC", t)).lower()
        if tag not in TAGS:
            raise SubmissionError("invalid_field", f'Unknown tag "{tag[:20]}".', "tags")
        if tag not in tags:
            tags.append(tag)
    if not 1 <= len(tags) <= 3:
        raise SubmissionError("invalid_field", "Pick 1 to 3 tags.", "tags")
    out["tags"] = tags

    source_url = _url(meta, "sourceUrl", "Source link")
    if source_url is not None:
        out["sourceUrl"] = source_url
        flags += _link_flags("sourceUrl", source_url)
    license_ = clean_text(meta, "license", "License", 0, 40, visible=True)
    if license_ is not None:
        out["license"] = license_
        flags += _screen(license_, "license", _reworded("license"), words)
    concept = clean_text(meta, "concept", "Concept", 0, 600, multiline=True, visible=True)
    if concept is not None:
        out["concept"] = concept
        flags += _screen(concept, "concept", _reworded("concept"), words, contact=True)

    verified = meta.get("verifiedOnChromatic")
    if verified is not None and not isinstance(verified, bool):
        raise SubmissionError("invalid_field", '"Verified on Chromatic" must be true or false.',
                              "verifiedOnChromatic")
    out["verifiedOnChromatic"] = verified is True

    email = clean_text(meta, "contactEmail", "Contact email", 1, EMAIL_MAX)
    if not EMAIL_RE.match(email or ""):
        raise SubmissionError("invalid_field", "Contact email must look like name@example.com.", "contactEmail")
    out["contactEmail"] = email

    if meta.get("confirmOriginal") is not True:
        raise SubmissionError("invalid_field", "Please confirm the game is original and yours to share.",
                              "confirmOriginal")
    out["flags"] = flags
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


def check_rom_title(title: str, words: Optional[WordFilter]) -> List[Dict[str, str]]:
    """The flags of a valid ROM's header title; content_rejected (field rom) for a blocked term."""
    return _screen(title, "rom", ROM_TITLE_REJECTED, words, commercial=True)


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
                 cover_size: int, flags: Optional[List[Dict[str, str]]] = None) -> Dict[str, Any]:
    """The pending record, keys in the worker's order, optional fields omitted when empty."""
    creator: Dict[str, Any] = {"name": meta["creatorName"]}
    if "creatorUrl" in meta:
        creator["url"] = meta["creatorUrl"]
    record: Dict[str, Any] = {"id": sub_id, "receivedAt": received_at}
    if "updates" in meta:
        record["updates"] = meta["updates"]
    record["title"] = meta["title"]
    record["description"] = meta["description"]
    if "controls" in meta:
        record["controls"] = meta["controls"]
    record["creator"] = creator
    record["tags"] = meta["tags"]
    for k in ("sourceUrl", "license", "concept"):
        if k in meta:
            record[k] = meta[k]
    record["verifiedOnChromatic"] = meta["verifiedOnChromatic"]
    record["contactEmail"] = meta["contactEmail"]
    record["rom"] = {"sizeBytes": info.size_bytes, "sha256": info.sha256, "cgb": info.cgb,
                     "headerTitle": info.title}
    record["cover"] = {"sizeBytes": cover_size}
    if flags:
        record["flags"] = flags
    return record


def record_meta(record: Dict[str, Any]) -> Dict[str, Any]:
    """Turn a stored record back into upload-form fields so the same rules can be re-applied
    (review.py approve and the local publish route; the worker's recordMeta)."""
    creator = record.get("creator") if isinstance(record.get("creator"), dict) else {}
    return {
        "updates": record.get("updates"),
        "title": record.get("title"),
        "description": record.get("description"),
        "controls": record.get("controls"),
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
        "flags": len(record.get("flags") or []),
        "updates": record.get("updates"),
    }
