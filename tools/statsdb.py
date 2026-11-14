"""Play counts and likes on sqlite3 for the local API, running the worker's own SQL.

The SQL is not copied: it is read from the block between the lines `/* SQL:BEGIN */` and
`/* SQL:END */` in site/_worker.js, so the local server and production run the same statements.
The block holds `SQL_SCHEMA` (a list of strings) and `SQL` (name: string pairs), one
single-quoted statement per line with ?N parameters.
"""

import os
import re
import secrets
import sqlite3
import threading
import time
from typing import Any, Callable, Dict, List, Optional, Sequence, Tuple

from rules import (
    DAY_S, LIKE_CHANGES_PER_DAY, PLAYS_PER_DAY, PRUNE_AFTER_DAYS, PRUNE_EVERY_S, client_day_hash,
    iso_timestamp, utc_day,
)

BEGIN = "/* SQL:BEGIN */"
END = "/* SQL:END */"

_LINE = re.compile(r"^\s*(?:([A-Za-z_][A-Za-z0-9_]*)\s*:\s*)?'([^'\\]*)',?\s*$")


class SqlBlockError(Exception):
    pass


def sql_block(worker_text: str) -> str:
    lines = worker_text.splitlines()
    starts = [i for i, line in enumerate(lines) if line.strip() == BEGIN]
    ends = [i for i, line in enumerate(lines) if line.strip() == END]
    if len(starts) != 1 or len(ends) != 1 or ends[0] < starts[0]:
        raise SqlBlockError(f"expected exactly one {BEGIN} ... {END} block")
    return "\n".join(lines[starts[0] + 1:ends[0]])


def parse_sql(worker_text: str) -> Tuple[List[str], Dict[str, str]]:
    """Returns (schema statements, {name: statement}) from the worker source."""
    schema: List[str] = []
    named: Dict[str, str] = {}
    in_schema = False
    for line in sql_block(worker_text).splitlines():
        stripped = line.strip()
        if stripped.startswith("export const SQL_SCHEMA"):
            in_schema = True
            continue
        if stripped.startswith("export const SQL "):
            in_schema = False
            continue
        m = _LINE.match(line)
        if not m:
            continue
        name, stmt = m.group(1), m.group(2)
        if name:
            if name in named:
                raise SqlBlockError(f"duplicate statement name {name}")
            named[name] = stmt
        elif in_schema:
            schema.append(stmt)
        else:
            raise SqlBlockError(f"unnamed statement outside SQL_SCHEMA: {stmt}")
    if not schema or not named:
        raise SqlBlockError("no SQL found in the worker's SQL block")
    return schema, named


def load_sql(worker_path: str) -> Tuple[List[str], Dict[str, str]]:
    with open(worker_path, "r", encoding="utf-8") as f:
        return parse_sql(f.read())


class StatsStore:
    """The three stats routes' storage. One connection, one lock; each write is one transaction."""

    def __init__(self, db_path: str, worker_path: str, now: Callable[[], float] = time.time) -> None:
        self.db_path = db_path
        self.schema, self.sql = load_sql(worker_path)
        self.now = now
        self.lock = threading.Lock()
        self.last_prune = float("-inf")
        self._conn: Optional[sqlite3.Connection] = None

    def _db(self) -> sqlite3.Connection:
        if self._conn is None:
            if self.db_path != ":memory:":
                os.makedirs(os.path.dirname(os.path.abspath(self.db_path)), exist_ok=True)
            conn = sqlite3.connect(self.db_path, check_same_thread=False, isolation_level=None)
            conn.row_factory = sqlite3.Row
            for stmt in self.schema:
                conn.execute(stmt)
            self._conn = conn
        return self._conn

    def close(self) -> None:
        with self.lock:
            if self._conn is not None:
                self._conn.close()
                self._conn = None

    def _batch(self, steps: Sequence[Tuple[str, Sequence[Any]]]) -> List[Tuple[int, List[sqlite3.Row]]]:
        """Like D1's batch(): one transaction, all or nothing. Returns (changes, rows) per statement."""
        conn = self._db()
        out = []
        conn.execute("BEGIN")
        try:
            for name, params in steps:
                cur = conn.execute(self.sql[name], tuple(params))
                rows = cur.fetchall()
                out.append((cur.rowcount if cur.rowcount >= 0 else 0, rows))
            conn.execute("COMMIT")
        except BaseException:
            conn.execute("ROLLBACK")
            raise
        return out

    def _maybe_prune(self, now: float) -> None:
        if now - self.last_prune < PRUNE_EVERY_S:
            return
        self.last_prune = now
        keep_from = utc_day(now - PRUNE_AFTER_DAYS * DAY_S)
        self._batch([("pruneMarks", (keep_from,)), ("pruneRates", (keep_from,))])

    def play(self, slug: str, voter: str, client: str) -> Optional[bool]:
        """True if counted, False if already counted today, None if rate limited."""
        now = self.now()
        day = utc_day(now)
        key = client_day_hash(client, day)
        nonce = secrets.token_hex(16)
        with self.lock:
            self._maybe_prune(now)
            row = self._db().execute(self.sql["rateGet"], (day, key, "play")).fetchone()
            if row and int(row["count"]) >= PLAYS_PER_DAY:
                return None
            res = self._batch([
                ("markInsert", (slug, voter, day, nonce)),
                ("playBump", (slug, day, voter, nonce)),
                ("rateBump", (day, key, "play")),
            ])
        return res[1][0] > 0

    def like(self, slug: str, voter: str, liked: bool, client: str) -> Optional[int]:
        """The new like total, or None if rate limited."""
        now = self.now()
        day = utc_day(now)
        key = client_day_hash(client, day)
        with self.lock:
            self._maybe_prune(now)
            row = self._db().execute(self.sql["rateGet"], (day, key, "like")).fetchone()
            if row and int(row["count"]) >= LIKE_CHANGES_PER_DAY:
                return None
            res = self._batch([
                ("likeAdd" if liked else "likeRemove", (slug, voter)),
                ("rateBump", (day, key, "like")),
                ("likeCount", (slug,)),
            ])
        rows = res[2][1]
        return int(rows[0]["likes"]) if rows else 0

    def stats(self) -> Dict[str, Any]:
        now = self.now()
        since = utc_day(now - 6 * DAY_S)
        with self.lock:
            res = self._batch([("statsPlays", (since,)), ("statsLikes", ())])
        games: Dict[str, Dict[str, int]] = {}

        def entry(slug: str) -> Dict[str, int]:
            return games.setdefault(slug, {"plays": 0, "plays7d": 0, "likes": 0})

        for r in res[0][1]:
            e = entry(r["slug"])
            e["plays"] = int(r["plays"] or 0)
            e["plays7d"] = int(r["plays7d"] or 0)
        for r in res[1][1]:
            entry(r["slug"])["likes"] = int(r["likes"] or 0)
        return {"games": games, "generatedAt": iso_timestamp(now)}

