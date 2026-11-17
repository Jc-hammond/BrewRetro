"""Rules the owner tools share with the production worker and the browser code.

These values and conventions cannot live in one file across languages. Each block names the
other copies that must agree with it; change them together.
"""

import datetime
import hashlib
import re
import secrets
import time

# Catalog. Must match site/_worker.js (SLUG_PATTERN, SLUG_MAX, TAGS) and
# site/assets/js/catalog.js (TAGS, SLUG_RE).
SLUG_RE = re.compile(r"^[a-z0-9]+(-[a-z0-9]+)*$")
SLUG_MAX = 48
TAGS = (
    "action", "adventure", "arcade", "platformer", "puzzle", "racing",
    "rpg", "shooter", "sports", "strategy", "other",
)
COVER_WIDTH = 160
COVER_HEIGHT = 144

# Submissions. Must match the constants at the top of site/_worker.js and the limits in
# site/assets/js/romcheck.js and site/assets/js/upload.js.
SUBMISSION_BODY_MAX = 3 * 1024 * 1024
SUBMISSION_ROM_MIN = 32 * 1024
SUBMISSION_ROM_MAX = 2 * 1024 * 1024
SUBMISSION_COVER_MAX = 200 * 1024
URL_MAX = 200
EMAIL_MAX = 120
# The optional "How to play" line (`controls`): one line, in submissions and in the catalog. Must
# match CONTROLS_MAX in site/_worker.js and FIELD_LIMITS.controls in site/assets/js/contract.js.
CONTROLS_MAX = 160
EMAIL_RE = re.compile(r"^[^\s@]+@[^\s@]+\.[^\s@]+$")
ID_RE = re.compile(r"^[a-z0-9]{6,12}-[0-9a-f]{8}$")
SUBMISSIONS_PER_DAY = 10
QUEUE_MAX = 100
ADMIN_TOKEN_MIN = 16
# The environment variable review.py and serve.py read the admin token from (the ADMIN_TOKEN secret).
ADMIN_TOKEN_ENV = "BREW_RETRO_ADMIN_TOKEN"

# Stats API. Must match the stats constants in site/_worker.js.
STATS_BODY_MAX = 1024
PLAYS_PER_DAY = 300
LIKE_CHANGES_PER_DAY = 60
STATS_MAX_AGE = 60
PRUNE_EVERY_S = 3600
PRUNE_AFTER_DAYS = 2
VOTER_RE = re.compile(r"^[0-9a-f]{32}$")

# Moderation. Must match the moderation constants at the top of site/_worker.js (the word lists
# themselves live only in the worker; tools/moderation.py reads them from there).
LOOKALIKES = {"0": "o", "1": "i", "3": "e", "4": "a", "5": "s", "7": "t", "@": "a", "$": "s", "!": "i"}
MATCH_SUFFIXES = ("s", "es", "ed", "er", "ers", "ing")
LINK_SHORTENERS = (
    "bit.ly", "bitly.com", "tinyurl.com", "t.co", "goo.gl", "ow.ly", "is.gd", "v.gd", "buff.ly",
    "rebrand.ly", "cutt.ly", "shorturl.at", "tiny.cc", "rb.gy", "t.ly", "s.id", "lnkd.in", "adf.ly",
    "shorte.st",
)
BAN_REASON_MAX = 200
BAN_BODY_MAX = 1024
SHA256_RE = re.compile(r"^[0-9a-f]{64}$")

# Reports. Must match the report constants at the top of site/_worker.js.
REPORT_BODY_MAX = 2048
REPORT_REASONS = ("broken", "not_original", "offensive", "other")
REPORT_DETAILS_MIN = 10
REPORT_DETAILS_MAX = 500
REPORTS_PER_DAY = 5
REPORTS_OPEN_MAX = 200

# Feedback about the site itself. Must match the feedback constants at the top of site/_worker.js.
FEEDBACK_BODY_MAX = 8192
FEEDBACK_KINDS = ("bug", "feature", "game", "other")
FEEDBACK_DETAILS_MAX = 2000
FEEDBACK_PAGE_MAX = 300
FEEDBACK_AGENT_MAX = 400
FEEDBACK_PER_DAY = 5
FEEDBACK_OPEN_MAX = 100

# The admin page. Must match the session and publishing constants at the top of site/_worker.js.
SESSION_COOKIE = "brew_admin"
SESSION_LABEL = "brew-retro admin session v1"
SESSION_MAX_AGE_S = 7 * 24 * 60 * 60
SESSION_BODY_MAX = 1024
PUBLISH_BODY_MAX = 1024
# The free plan's daily function requests, as the worker's DAILY_REQUEST_LIMIT (the usage meter).
DAILY_REQUEST_LIMIT = 100000

# The public site's address, for the absolute links that link previews and search engines need
# (og:url, og:image, canonical, the sitemap). Must match PUBLIC_ORIGIN in site/_worker.js and the
# addresses written into the <head> of site/index.html, about.html, upload.html, game.html and
# site/robots.txt; tests/test_pagemeta.py checks they agree.
PUBLIC_ORIGIN = "https://playbrewretro.com"

# ROMs, covers and cards are cached for a day (site/_headers) at addresses an update of the game
# keeps, so links to them carry `?v=` and this many hex digits of the ROM's SHA-256. Must match
# ASSET_VERSION_LENGTH in site/_worker.js, site/assets/js/catalog.js, site/play/session.js and
# site/admin/library.js.
ASSET_VERSION_LENGTH = 12


def asset_version(game: object) -> str:
    """`?v=<first 12 hex of the ROM's SHA-256>` for a catalog entry, or '' without one."""
    rom = game.get("rom") if isinstance(game, dict) else None
    sha = rom.get("sha256") if isinstance(rom, dict) else None
    return f"?v={sha[:ASSET_VERSION_LENGTH]}" if isinstance(sha, str) and SHA256_RE.fullmatch(sha) else ""

DAY_S = 86400
_BASE36 = "0123456789abcdefghijklmnopqrstuvwxyz"


def utc_day(ts: float) -> str:
    """YYYY-MM-DD in UTC, like the worker's utcDay()."""
    return datetime.datetime.fromtimestamp(ts, datetime.timezone.utc).strftime("%Y-%m-%d")


def iso_timestamp(ts: float) -> str:
    """UTC timestamp with milliseconds, like JavaScript's Date.prototype.toISOString()."""
    t = datetime.datetime.fromtimestamp(ts, datetime.timezone.utc)
    return t.strftime("%Y-%m-%dT%H:%M:%S.") + f"{t.microsecond // 1000:03d}Z"


def client_day_hash(client: str, day: str) -> str:
    """SHA-256 hex of client address + UTC day: the only form in which a client is ever kept."""
    return hashlib.sha256((client + day).encode("utf-8")).hexdigest()


def new_submission_id() -> str:
    """`<milliseconds since the epoch in base 36>-<8 random hex chars>`, like the worker."""
    n = int(time.time() * 1000)
    out = ""
    while n:
        n, r = divmod(n, 36)
        out = _BASE36[r] + out
    return f"{out or '0'}-{secrets.token_hex(4)}"


def is_valid_id(value: object) -> bool:
    return isinstance(value, str) and bool(ID_RE.match(value))


def is_valid_slug(slug: object) -> bool:
    return isinstance(slug, str) and len(slug) <= SLUG_MAX and SLUG_RE.fullmatch(slug) is not None


def is_valid_voter(voter: object) -> bool:
    return isinstance(voter, str) and VOTER_RE.fullmatch(voter) is not None
