"""The moderation text rules, the Python copy of the "Moderation" section of site/_worker.js.

The word lists are not copied: they are read from the block between the lines
`/* MODERATION:BEGIN */` and `/* MODERATION:END */` in site/_worker.js, so the local API and
production filter with the same words. Everything else here must behave exactly like the worker;
tests/moderation-cases.json is run against both copies so they cannot drift.

    lists = load_word_lists(WORKER_PATH)       # {"blocked": [...], "flagged": [...], "commercial": [...], "allowed": [...]}
    words = WordFilter(**lists)
    words.blocked.find(tokens("some text", words.allowed))   # the matched term, or None

Matching: normalise a copy of the text (NFKD, drop combining marks, lowercase, map look-alikes),
split it into letter-only tokens, join runs of single-letter tokens ("f u n" -> "fun"), collapse
runs of the same letter, then compare whole tokens with the terms (each optionally followed by
one of the suffixes). A `!` counts as an `i` only when a letter follows it, so the `!` that ends
a sentence stays punctuation.

Collapsing makes some ordinary words equal a term. A word written plainly (no look-alikes, not
spelled out letter by letter) as one of the `allowed` spellings matches nothing; any other way of
writing it is still matched.
"""

import json
import re
import unicodedata
from typing import AbstractSet, Dict, Iterable, List, Optional, Sequence, Set, Tuple
from urllib.parse import urlsplit

from rules import LINK_SHORTENERS, LOOKALIKES, MATCH_SUFFIXES

BEGIN = "/* MODERATION:BEGIN */"
END = "/* MODERATION:END */"
LIST_NAMES = (("blocked", "BLOCKED_TERMS"), ("flagged", "FLAGGED_TERMS"), ("commercial", "COMMERCIAL_TERMS"),
              ("allowed", "ALLOWED_SPELLINGS"))


class WordListError(Exception):
    """The worker's moderation block is missing or malformed."""


# --- the word lists, read from site/_worker.js --------------------------------------------

def read_word_lists(worker_text: str) -> Dict[str, List[str]]:
    """Parse the four arrays out of the marked block. Raises WordListError on any problem."""
    lines = worker_text.splitlines()
    starts = [i for i, line in enumerate(lines) if line.strip() == BEGIN]
    ends = [i for i, line in enumerate(lines) if line.strip() == END]
    if len(starts) != 1 or len(ends) != 1 or ends[0] < starts[0]:
        raise WordListError(f"expected exactly one {BEGIN} ... {END} block in the worker")
    block = "\n".join(lines[starts[0] + 1:ends[0]])
    out: Dict[str, List[str]] = {}
    for key, name in LIST_NAMES:
        found = re.findall(r"^\s*(?:export\s+)?const\s+" + name + r"\s*=\s*(\[.*?\])\s*;", block, re.M | re.S)
        if len(found) != 1:
            raise WordListError(f"expected one `const {name} = [...];` in the moderation block")
        try:
            terms = json.loads(found[0])
        except ValueError as e:
            raise WordListError(f"{name} is not a JSON-compatible array literal: {e}")
        if not terms or not all(isinstance(t, str) and t for t in terms):
            raise WordListError(f"{name} must be a non-empty array of non-empty strings")
        out[key] = terms
    return out


def load_word_lists(worker_path: str) -> Dict[str, List[str]]:
    with open(worker_path, "r", encoding="utf-8") as f:
        return read_word_lists(f.read())


# --- normalising and matching -------------------------------------------------------------

def _is_letter(ch: str) -> bool:
    return unicodedata.category(ch).startswith("L")


def collapse(token: str) -> str:
    """Runs of the same character become one: "cooool" -> "col"."""
    out = []
    for ch in token:
        if not out or out[-1] != ch:
            out.append(ch)
    return "".join(out)


def tokens(text: str, allowed: AbstractSet[str] = frozenset()) -> List[str]:
    """The comparable tokens of a text, as defined in the module docstring. A word written plainly
    as one of the `allowed` spellings leaves an empty token: it matches no term, and still keeps
    its neighbours apart."""
    folded = "".join(ch for ch in unicodedata.normalize("NFKD", text)
                     if not unicodedata.category(ch).startswith("M")).lower()
    raw: List[str] = []
    cur: List[str] = []
    plain = True  # no look-alike has been mapped into `cur`

    def end_token() -> None:
        nonlocal plain
        if cur:
            word = "".join(cur)
            raw.append("" if plain and word in allowed else word)
            cur.clear()
        plain = True

    i, n = 0, len(folded)
    while i < n:
        ch = folded[i]
        if ch == "!":
            j = i
            while j < n and folded[j] == "!":
                j += 1
            nxt = folded[j] if j < n else ""
            letter_next = bool(nxt) and (_is_letter(nxt) or (nxt in LOOKALIKES and nxt != "!"))
            if letter_next:
                cur.extend("i" * (j - i))
                plain = False
            else:
                end_token()
            i = j
            continue
        mapped = LOOKALIKES.get(ch, ch)
        if _is_letter(mapped):
            cur.append(mapped)
            if mapped != ch:
                plain = False
        else:
            end_token()
        i += 1
    end_token()

    joined: List[str] = []
    run = ""
    for t in raw:
        if len(t) == 1:
            run += t
            continue
        if run:
            joined.append(run)
            run = ""
        joined.append(t)
    if run:
        joined.append(run)
    return [collapse(t) for t in joined]


class Matcher:
    """Whole-token matching of one word list; terms may span several consecutive tokens."""

    def __init__(self, terms: Iterable[str]) -> None:
        self.single: Dict[str, str] = {}
        self.multi: Dict[str, List[Tuple[str, List[str], Set[str]]]] = {}
        for term in terms:
            toks = tokens(term)
            if not toks:
                continue
            last = toks[-1]
            variants = {last} | {collapse(last + s) for s in MATCH_SUFFIXES}
            if len(toks) == 1:
                for v in variants:
                    self.single.setdefault(v, term)
            else:
                self.multi.setdefault(toks[0], []).append((term, toks[1:-1], variants))

    def find(self, toks: Sequence[str]) -> Optional[str]:
        """The first term found in the token list, or None."""
        for i, t in enumerate(toks):
            hit = self.single.get(t)
            if hit is not None:
                return hit
            for term, middle, last in self.multi.get(t, ()):
                end = i + 1 + len(middle)
                if end < len(toks) and list(toks[i + 1:end]) == middle and toks[end] in last:
                    return term
        return None


class WordFilter:
    """The three matchers, built once, and the allowed spellings to tokenise screened text with."""

    def __init__(self, blocked: Iterable[str], flagged: Iterable[str], commercial: Iterable[str],
                 allowed: Iterable[str] = ()) -> None:
        self.blocked = Matcher(blocked)
        self.flagged = Matcher(flagged)
        self.commercial = Matcher(commercial)
        self.allowed = frozenset(allowed)

    @classmethod
    def from_worker(cls, worker_path: str) -> "WordFilter":
        return cls(**load_word_lists(worker_path))


# --- rule 1a: hidden and deceptive characters ---------------------------------------------

# \p{Extended_Pictographic}, which Python 3.9's unicodedata does not know. Generated from V8's
# own property tables (Chrome 156), the engine the Workers runtime uses.
_EXT_PICT = (
    (0xA9, 0xA9), (0xAE, 0xAE), (0x203C, 0x203C), (0x2049, 0x2049), (0x2122, 0x2122), (0x2139, 0x2139),
    (0x2194, 0x2199), (0x21A9, 0x21AA), (0x231A, 0x231B), (0x2328, 0x2328), (0x23CF, 0x23CF),
    (0x23E9, 0x23F3), (0x23F8, 0x23FA), (0x24C2, 0x24C2), (0x25AA, 0x25AB), (0x25B6, 0x25B6),
    (0x25C0, 0x25C0), (0x25FB, 0x25FE), (0x2600, 0x2604), (0x260E, 0x260E), (0x2611, 0x2611),
    (0x2614, 0x2615), (0x2618, 0x2618), (0x261D, 0x261D), (0x2620, 0x2620), (0x2622, 0x2623),
    (0x2626, 0x2626), (0x262A, 0x262A), (0x262E, 0x262F), (0x2638, 0x263A), (0x2640, 0x2640),
    (0x2642, 0x2642), (0x2648, 0x2653), (0x265F, 0x2660), (0x2663, 0x2663), (0x2665, 0x2666),
    (0x2668, 0x2668), (0x267B, 0x267B), (0x267E, 0x267F), (0x2692, 0x2697), (0x2699, 0x2699),
    (0x269B, 0x269C), (0x26A0, 0x26A1), (0x26A7, 0x26A7), (0x26AA, 0x26AB), (0x26B0, 0x26B1),
    (0x26BD, 0x26BE), (0x26C4, 0x26C5), (0x26C8, 0x26C8), (0x26CE, 0x26CF), (0x26D1, 0x26D1),
    (0x26D3, 0x26D4), (0x26E9, 0x26EA), (0x26F0, 0x26F5), (0x26F7, 0x26FA), (0x26FD, 0x26FD),
    (0x2702, 0x2702), (0x2705, 0x2705), (0x2708, 0x270D), (0x270F, 0x270F), (0x2712, 0x2712),
    (0x2714, 0x2714), (0x2716, 0x2716), (0x271D, 0x271D), (0x2721, 0x2721), (0x2728, 0x2728),
    (0x2733, 0x2734), (0x2744, 0x2744), (0x2747, 0x2747), (0x274C, 0x274C), (0x274E, 0x274E),
    (0x2753, 0x2755), (0x2757, 0x2757), (0x2763, 0x2764), (0x2795, 0x2797), (0x27A1, 0x27A1),
    (0x27B0, 0x27B0), (0x27BF, 0x27BF), (0x2934, 0x2935), (0x2B05, 0x2B07), (0x2B1B, 0x2B1C),
    (0x2B50, 0x2B50), (0x2B55, 0x2B55), (0x3030, 0x3030), (0x303D, 0x303D), (0x3297, 0x3297),
    (0x3299, 0x3299), (0x1F004, 0x1F004), (0x1F02C, 0x1F02F), (0x1F094, 0x1F09F), (0x1F0AF, 0x1F0B0),
    (0x1F0C0, 0x1F0C0), (0x1F0CF, 0x1F0D0), (0x1F0F6, 0x1F0FF), (0x1F170, 0x1F171), (0x1F17E, 0x1F17F),
    (0x1F18E, 0x1F18E), (0x1F191, 0x1F19A), (0x1F1AE, 0x1F1E5), (0x1F201, 0x1F20F), (0x1F21A, 0x1F21A),
    (0x1F22F, 0x1F22F), (0x1F232, 0x1F23A), (0x1F23C, 0x1F23F), (0x1F249, 0x1F25F), (0x1F266, 0x1F321),
    (0x1F324, 0x1F393), (0x1F396, 0x1F397), (0x1F399, 0x1F39B), (0x1F39E, 0x1F3F0), (0x1F3F3, 0x1F3F5),
    (0x1F3F7, 0x1F3FA), (0x1F400, 0x1F4FD), (0x1F4FF, 0x1F53D), (0x1F549, 0x1F54E), (0x1F550, 0x1F567),
    (0x1F56F, 0x1F570), (0x1F573, 0x1F57A), (0x1F587, 0x1F587), (0x1F58A, 0x1F58D), (0x1F590, 0x1F590),
    (0x1F595, 0x1F596), (0x1F5A4, 0x1F5A5), (0x1F5A8, 0x1F5A8), (0x1F5B1, 0x1F5B2), (0x1F5BC, 0x1F5BC),
    (0x1F5C2, 0x1F5C4), (0x1F5D1, 0x1F5D3), (0x1F5DC, 0x1F5DE), (0x1F5E1, 0x1F5E1), (0x1F5E3, 0x1F5E3),
    (0x1F5E8, 0x1F5E8), (0x1F5EF, 0x1F5EF), (0x1F5F3, 0x1F5F3), (0x1F5FA, 0x1F64F), (0x1F680, 0x1F6C5),
    (0x1F6CB, 0x1F6D2), (0x1F6D5, 0x1F6E5), (0x1F6E9, 0x1F6E9), (0x1F6EB, 0x1F6F0), (0x1F6F3, 0x1F6FF),
    (0x1F7DA, 0x1F7FF), (0x1F80C, 0x1F80F), (0x1F848, 0x1F84F), (0x1F85A, 0x1F85F), (0x1F888, 0x1F88F),
    (0x1F8AE, 0x1F8AF), (0x1F8BC, 0x1F8BF), (0x1F8C2, 0x1F8CF), (0x1F8D9, 0x1F8FF), (0x1F90C, 0x1F93A),
    (0x1F93C, 0x1F945), (0x1F947, 0x1F9FF), (0x1FA58, 0x1FA5F), (0x1FA6E, 0x1FAFF), (0x1FC00, 0x1FFFD),
)


def _is_ext_pict(ch: str) -> bool:
    cp = ord(ch)
    return any(lo <= cp <= hi for lo, hi in _EXT_PICT)


def has_hidden_chars(text: str) -> bool:
    """Rule 1a: format characters (except an emoji ZWJ), private-use characters, or three
    combining marks in a row. Apply it to NFC-normalised text, as the worker does."""
    prev = before_prev = ""
    marks = 0
    for ch in text:
        cat = unicodedata.category(ch)
        if cat == "Co":
            return True
        if cat == "Cf" and not (ch == "\u200d" and _ends_emoji(before_prev, prev)):
            return True
        marks = marks + 1 if cat.startswith("M") else 0
        if marks >= 3:
            return True
        before_prev, prev = prev, ch
    return False


def _ends_emoji(before_prev: str, prev: str) -> bool:
    """True when the text so far ends with an emoji, optionally followed by a variation selector
    or a skin-tone modifier: the only place a zero-width joiner is allowed."""
    if not prev:
        return False
    if _is_ext_pict(prev):
        return True
    is_modifier = prev == "\ufe0f" or 0x1F3FB <= ord(prev) <= 0x1F3FF
    return is_modifier and bool(before_prev) and _is_ext_pict(before_prev)


# --- flags that need no word list ---------------------------------------------------------

_EMAIL_IN_TEXT = re.compile(r"[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}")
_PHONE_IN_TEXT = re.compile(r"(?:\+ ?)?\(?[0-9](?:[ .()-]*[0-9]){8,}")
_NUMERIC_LABEL = re.compile(r"^(?:[0-9]+|0x[0-9a-f]*)$")

NOTE_EMAIL = "Looks like it contains an email address."
NOTE_PHONE = "Looks like it contains a phone number."
NOTE_IP_HOST = "The link points at an IP address instead of a domain name."
NOTE_PUNYCODE = "The link uses a punycode (xn--) or non-ASCII domain name, which can imitate another site."
NOTE_SHORTENER = "The link goes through a link shortener, so its real destination is hidden."


def language_note(term: str) -> str:
    return f'Contains crude language ("{term}").'


def commercial_note(term: str) -> str:
    return f'Looks like the name of a commercial game or publisher ("{term}").'


def contact_note(text: str) -> Optional[str]:
    if _EMAIL_IN_TEXT.search(text):
        return NOTE_EMAIL
    if _PHONE_IN_TEXT.search(text):
        return NOTE_PHONE
    return None


def link_note(url: str) -> Optional[str]:
    """Why a (valid https) link deserves a second look, or None."""
    try:
        host = (urlsplit(url).hostname or "").rstrip(".")
    except ValueError:
        return None
    if ":" in host or host.startswith("[") or _NUMERIC_LABEL.match(host.split(".")[-1]):
        return NOTE_IP_HOST
    if any(ord(c) > 0x7F for c in host) or any(label.startswith("xn--") for label in host.split(".")):
        return NOTE_PUNYCODE
    bare = host[4:] if host.startswith("www.") else host
    if bare in LINK_SHORTENERS:
        return NOTE_SHORTENER
    return None
