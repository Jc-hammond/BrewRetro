"""Reading and editing site/games.json.

Edits are made on the JSON *text*, not by re-serialising the whole file, so existing entries
keep their exact formatting and key order. Adding a game and then removing it gives back the
original file byte for byte.
"""

import json
import os
from typing import Any, Dict, List, Optional, Set, Tuple

CATALOG_NAME = "games.json"


class CatalogError(Exception):
    """The catalog file cannot be read or edited safely."""


def catalog_path(site_dir: str) -> str:
    return os.path.join(site_dir, CATALOG_NAME)


def read_catalog_text(site_dir: str) -> str:
    path = catalog_path(site_dir)
    try:
        with open(path, "r", encoding="utf-8", newline="") as f:
            return f.read()
    except OSError as e:
        raise CatalogError(f"cannot read {path}: {e}") from e


# --- locating the games array in the text ----------------------------------------------

def _skip_ws(text: str, i: int) -> int:
    while i < len(text) and text[i] in " \t\r\n":
        i += 1
    return i


def _skip_string(text: str, i: int) -> int:
    """`i` points at an opening quote; return the index just past the closing quote."""
    i += 1
    while i < len(text):
        c = text[i]
        if c == "\\":
            i += 2
            continue
        if c == '"':
            return i + 1
        i += 1
    raise CatalogError("unterminated string in catalog")


def _skip_value(text: str, i: int) -> int:
    """Return the index just past the JSON value starting at `i`."""
    c = text[i]
    if c == '"':
        return _skip_string(text, i)
    if c in "{[":
        depth = 0
        while i < len(text):
            c = text[i]
            if c == '"':
                i = _skip_string(text, i)
                continue
            if c in "{[":
                depth += 1
            elif c in "}]":
                depth -= 1
                if depth == 0:
                    return i + 1
            i += 1
        raise CatalogError("unbalanced brackets in catalog")
    while i < len(text) and text[i] not in ",}] \t\r\n":
        i += 1
    return i


def locate_games_array(text: str) -> Tuple[int, int, List[Tuple[int, int]]]:
    """Return (index of '[', index of ']', [(start, end) of each element]) for top-level "games"."""
    i = _skip_ws(text, 0)
    if i >= len(text) or text[i] != "{":
        raise CatalogError("catalog is not a JSON object")
    i += 1
    while True:
        i = _skip_ws(text, i)
        if i >= len(text) or text[i] == "}":
            raise CatalogError('catalog has no top-level "games" array')
        if text[i] == ",":
            i += 1
            continue
        if text[i] != '"':
            raise CatalogError("unexpected character in catalog")
        key_end = _skip_string(text, i)
        key = json.loads(text[i:key_end])
        i = _skip_ws(text, key_end)
        if text[i] != ":":
            raise CatalogError("expected ':' in catalog")
        i = _skip_ws(text, i + 1)
        if key == "games":
            if text[i] != "[":
                raise CatalogError('"games" is not an array')
            open_idx = i
            elements: List[Tuple[int, int]] = []
            i += 1
            while True:
                i = _skip_ws(text, i)
                if text[i] == "]":
                    return open_idx, i, elements
                if text[i] == ",":
                    i += 1
                    continue
                end = _skip_value(text, i)
                elements.append((i, end))
                i = end
        i = _skip_value(text, i)


# --- formatting a new entry in the house style -------------------------------------------

def _dump(value: Any) -> str:
    return json.dumps(value, ensure_ascii=False)


def _inline(value: Any) -> str:
    if isinstance(value, dict):
        if not value:
            return "{}"
        return "{ " + ", ".join(f"{_dump(k)}: {_inline(v)}" for k, v in value.items()) + " }"
    if isinstance(value, list):
        return "[" + ", ".join(_inline(v) for v in value) + "]"
    return _dump(value)


INLINE_KEYS = {"creator", "tags"}


def format_entry(entry: Dict[str, Any], indent: int) -> str:
    """Format a game entry with 2-space nesting, `creator` and `tags` on one line (as seeded)."""
    pad = " " * indent
    lines = ["{"]
    items = list(entry.items())
    for n, (k, v) in enumerate(items):
        comma = "," if n < len(items) - 1 else ""
        if isinstance(v, dict) and k not in INLINE_KEYS:
            sub = list(v.items())
            lines.append(f"{pad}  {_dump(k)}: {{")
            for m, (sk, sv) in enumerate(sub):
                sc = "," if m < len(sub) - 1 else ""
                lines.append(f"{pad}    {_dump(sk)}: {_inline(sv)}{sc}")
            lines.append(f"{pad}  }}{comma}")
        else:
            lines.append(f"{pad}  {_dump(k)}: {_inline(v)}{comma}")
    lines.append(pad + "}")
    return "\n".join(lines)


def _element_indent(text: str, start: int) -> int:
    line_start = text.rfind("\n", 0, start) + 1
    seg = text[line_start:start]
    return len(seg) if seg.strip() == "" else 4


def insert_first_entry(text: str, entry: Dict[str, Any]) -> str:
    """Return catalog text with `entry` inserted as the first element of "games"."""
    open_idx, close_idx, elements = locate_games_array(text)
    if elements:
        first_start = elements[0][0]
        indent = _element_indent(text, first_start)
        between = text[open_idx + 1:first_start]  # e.g. "\n    "
        new = text[:first_start] + format_entry(entry, indent) + "," + between + text[first_start:]
    else:
        line_start = text.rfind("\n", 0, open_idx) + 1
        base = len(text[line_start:open_idx]) - len(text[line_start:open_idx].lstrip())
        indent = base + 2
        new = (
            text[:open_idx + 1] + "\n" + " " * indent + format_entry(entry, indent)
            + "\n" + " " * base + text[close_idx:]
        )
    _check_roundtrip(text, new, lambda games: [entry] + games)
    return new


def remove_entry(text: str, index: int) -> str:
    """Return catalog text with element `index` of "games" removed, leaving the rest untouched."""
    open_idx, close_idx, elements = locate_games_array(text)
    if not 0 <= index < len(elements):
        raise CatalogError(f"no catalog entry at index {index}")
    if len(elements) == 1:
        new = text[:open_idx + 1] + text[close_idx:]
    elif index < len(elements) - 1:
        new = text[:elements[index][0]] + text[elements[index + 1][0]:]
    else:
        new = text[:elements[index - 1][1]] + text[elements[index][1]:]
    _check_roundtrip(text, new, lambda games: games[:index] + games[index + 1:])
    return new


def replace_entry(text: str, index: int, entry: Dict[str, Any]) -> str:
    """Return catalog text with element `index` of "games" replaced by `entry` in the house style,
    at the same place and indent, leaving the rest untouched (an update of a live game)."""
    _, _, elements = locate_games_array(text)
    if not 0 <= index < len(elements):
        raise CatalogError(f"no catalog entry at index {index}")
    start, end = elements[index]
    new = text[:start] + format_entry(entry, _element_indent(text, start)) + text[end:]
    _check_roundtrip(text, new, lambda games: games[:index] + [entry] + games[index + 1:])
    return new


def _check_roundtrip(old: str, new: str, expected_games) -> None:
    """Make sure the text edit produced exactly the intended data before anything is written."""
    try:
        old_data = json.loads(old)
        new_data = json.loads(new)
    except json.JSONDecodeError as e:
        raise CatalogError(f"internal error: edited catalog is not valid JSON ({e})") from e
    want = dict(old_data)
    want["games"] = expected_games(list(old_data["games"]))
    if new_data != want:
        raise CatalogError("internal error: edited catalog does not match the intended change")


def load_games(text: str) -> List[Dict[str, Any]]:
    try:
        data = json.loads(text)
    except json.JSONDecodeError as e:
        raise CatalogError(f"games.json is not valid JSON: {e}") from e
    if not isinstance(data, dict) or not isinstance(data.get("games"), list):
        raise CatalogError('games.json must be an object with a "games" array')
    return data["games"]


def find_index(games: List[Dict[str, Any]], slug: str) -> Optional[int]:
    for i, g in enumerate(games):
        if isinstance(g, dict) and g.get("slug") == slug:
            return i
    return None


def slugs_of(games: List[Any]) -> Set[str]:
    """Every slug in the catalog."""
    return {g["slug"] for g in games if isinstance(g, dict) and isinstance(g.get("slug"), str)}


def rom_shas_of(games: List[Any]) -> Dict[str, str]:
    """{ROM sha256: slug} for every entry that records one."""
    out: Dict[str, str] = {}
    for g in games:
        rom = g.get("rom") if isinstance(g, dict) else None
        if isinstance(rom, dict) and isinstance(rom.get("sha256"), str):
            out[rom["sha256"]] = str(g.get("slug"))
    return out
