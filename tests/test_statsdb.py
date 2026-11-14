"""The stats API: the worker's SQL proven on sqlite3, and the local routes over HTTP."""

import calendar
import json
import os
import re
import sqlite3
import unittest

from apihelpers import ApiServerCase
from helpers import make_entry, make_png, make_rom, write_site

import serve
import statsdb
from files import STATS_DB_NAME, WORKER_PATH
from rules import LIKE_CHANGES_PER_DAY, PLAYS_PER_DAY

VOTER = "a" * 32
VOTER2 = "0123456789abcdef0123456789abcdef"
T0 = calendar.timegm((2026, 11, 13, 22, 10, 0)) + 0.0  # 2026-11-13T22:10:00Z
DAY = 86400


class WorkerSqlTests(unittest.TestCase):
    """Every statement between /* SQL:BEGIN */ and /* SQL:END */ in site/_worker.js is valid SQLite."""

    def setUp(self):
        with open(WORKER_PATH, encoding="utf-8") as f:
            self.text = f.read()
        self.schema, self.sql = statsdb.parse_sql(self.text)

    def test_block_found_and_complete(self):
        self.assertEqual(self.text.count(statsdb.BEGIN), 1)
        self.assertEqual(self.text.count(statsdb.END), 1)
        self.assertEqual(len(self.schema), 6)
        self.assertEqual(set(self.sql), {"rateGet", "rateBump", "markInsert", "playBump", "likeAdd", "likeRemove",
                                         "likeCount", "statsPlays", "statsLikes", "pruneMarks", "pruneRates",
                                         "usageAdd", "usageAlert", "emailCount", "usageGet"})
        # Nothing in the block was skipped by the parser: every quoted string was read.
        code = "\n".join(l for l in statsdb.sql_block(self.text).splitlines() if not l.strip().startswith("//"))
        self.assertEqual(code.count("'"), 2 * (len(self.schema) + len(self.sql)))

    def test_every_statement_runs_on_sqlite(self):
        conn = sqlite3.connect(":memory:")
        for stmt in self.schema:
            conn.execute(stmt)
        for stmt in self.schema:  # idempotent
            conn.execute(stmt)
        params = {
            "rateGet": ("2026-11-13", "k" * 64, "play"),
            "rateBump": ("2026-11-13", "k" * 64, "play"),
            "markInsert": ("meteor-mayhem", VOTER, "2026-11-13", "n1"),
            "playBump": ("meteor-mayhem", "2026-11-13", VOTER, "n1"),
            "likeAdd": ("meteor-mayhem", VOTER),
            "likeRemove": ("meteor-mayhem", VOTER),
            "likeCount": ("meteor-mayhem",),
            "statsPlays": ("2026-11-07",),
            "statsLikes": (),
            "pruneMarks": ("2026-11-11",),
            "pruneRates": ("2026-11-11",),
            "usageAdd": ("2026-11-13", 20),
            "usageAlert": ("2026-11-13", 50),
            "emailCount": ("2026-11-13", 30),
            "usageGet": ("2026-11-13",),
        }
        self.assertEqual(set(params), set(self.sql))
        for name, stmt in self.sql.items():
            with self.subTest(name=name):
                n = stmt.count("?")
                self.assertEqual(n and max(int(x) for x in re.findall(r"\?(\d+)", stmt)), len(params[name]))
                conn.execute(stmt, params[name]).fetchall()

    def test_statement_semantics(self):
        conn = sqlite3.connect(":memory:")
        conn.row_factory = sqlite3.Row
        for stmt in self.schema:
            conn.execute(stmt)
        q = self.sql

        def play(voter, day, nonce):
            a = conn.execute(q["markInsert"], ("g", voter, day, nonce)).rowcount
            b = conn.execute(q["playBump"], ("g", day, voter, nonce)).rowcount
            return a, b

        self.assertEqual(play(VOTER, "2026-11-13", "n1"), (1, 1))
        self.assertEqual(play(VOTER, "2026-11-13", "n2"), (0, 0))  # same voter, same day: no count
        self.assertEqual(play(VOTER2, "2026-11-13", "n3"), (1, 1))
        self.assertEqual(play(VOTER, "2026-11-01", "n4"), (1, 1))
        rows = {r["slug"]: dict(r) for r in conn.execute(q["statsPlays"], ("2026-11-07",))}
        self.assertEqual(rows["g"], {"slug": "g", "plays": 3, "plays7d": 2})
        self.assertEqual(conn.execute(q["likeAdd"], ("g", VOTER)).rowcount, 1)
        self.assertEqual(conn.execute(q["likeAdd"], ("g", VOTER)).rowcount, 0)
        self.assertEqual(conn.execute(q["likeCount"], ("g",)).fetchone()["likes"], 1)
        self.assertEqual(conn.execute(q["likeRemove"], ("g", VOTER)).rowcount, 1)
        self.assertEqual(conn.execute(q["likeCount"], ("g",)).fetchone()["likes"], 0)
        conn.execute(q["rateBump"], ("2026-11-13", "k", "like"))
        conn.execute(q["rateBump"], ("2026-11-13", "k", "like"))
        self.assertEqual(conn.execute(q["rateGet"], ("2026-11-13", "k", "like")).fetchone()["count"], 2)
        self.assertIsNone(conn.execute(q["rateGet"], ("2026-11-13", "k", "play")).fetchone())
        self.assertEqual(conn.execute(q["pruneMarks"], ("2026-11-11",)).rowcount, 1)
        self.assertEqual(conn.execute(q["pruneRates"], ("2026-11-14",)).rowcount, 1)

    def test_usage_and_email_cap_semantics(self):
        """What the worker's usage alerts rely on (they run only in the worker, so only the SQL is tested here)."""
        conn = sqlite3.connect(":memory:")
        conn.row_factory = sqlite3.Row
        for stmt in self.schema:
            conn.execute(stmt)
        q = self.sql

        def add(day):
            return dict(conn.execute(q["usageAdd"], (day, 20)).fetchone())

        self.assertEqual(add("2026-11-13"), {"requests": 20, "alerted": 0})
        self.assertEqual(add("2026-11-13"), {"requests": 40, "alerted": 0})
        self.assertEqual(add("2026-11-14"), {"requests": 20, "alerted": 0}, "a new UTC day starts again")
        self.assertEqual(conn.execute(q["usageAlert"], ("2026-11-13", 50)).rowcount, 1)
        self.assertEqual(conn.execute(q["usageAlert"], ("2026-11-13", 50)).rowcount, 0, "one alert per threshold")
        self.assertEqual(conn.execute(q["usageAlert"], ("2026-11-13", 80)).rowcount, 1)
        self.assertEqual(conn.execute(q["usageAlert"], ("2026-11-13", 50)).rowcount, 0, "never back down")
        self.assertEqual(add("2026-11-13")["alerted"], 80)
        self.assertEqual(conn.execute(q["usageGet"], ("2026-11-13",)).fetchone()["requests"], 60, "the meter's read")
        self.assertIsNone(conn.execute(q["usageGet"], ("2026-11-12",)).fetchone(), "no row: nothing sampled that day")
        sent = [conn.execute(q["emailCount"], ("2026-11-15", 3)).rowcount for _ in range(5)]
        self.assertEqual(sent, [1, 1, 1, 0, 0], "the first email makes the row; the cap stops the fourth")
        self.assertEqual(conn.execute(q["emailCount"], ("2026-11-15", 4)).rowcount, 1, "a higher cap allows one more")
        row = conn.execute("SELECT requests, alerted, emails FROM usage_days WHERE day = '2026-11-15'").fetchone()
        self.assertEqual(tuple(row), (0, 0, 4))

    def test_parser_rejects_missing_or_duplicate_markers(self):
        with self.assertRaises(statsdb.SqlBlockError):
            statsdb.parse_sql("no block here")
        with self.assertRaises(statsdb.SqlBlockError):
            statsdb.parse_sql(f"{statsdb.BEGIN}\n{statsdb.END}\n{statsdb.BEGIN}\n{statsdb.END}\n")


class StatsApiCase(ApiServerCase):
    def setUp(self):
        super().setUp()
        rom2 = make_rom(seed=10)
        write_site(self.site, [(make_entry("old-game", self.live_rom), self.live_rom, make_png()),
                               (make_entry("star-hop", rom2), rom2, make_png())])
        self.t = T0
        self.api.stats.now = lambda: self.t

    def post(self, path, body, ip="198.51.100.4", ctype="application/json", raw=False, headers=None):
        data = body if raw else json.dumps(body).encode()
        h = {"Content-Type": ctype, "CF-Connecting-IP": ip} if ctype is not None else {"CF-Connecting-IP": ip}
        h.update(headers or {})
        return self.call("POST", path, token=None, body=data, headers=h)

    def play(self, slug="old-game", voter=VOTER, **kw):
        return self.post("/api/plays", {"slug": slug, "voter": voter}, **kw)

    def like(self, slug="old-game", voter=VOTER, liked=True, **kw):
        return self.post("/api/likes", {"slug": slug, "voter": voter, "liked": liked}, **kw)

    def stats(self):
        status, h, data = self.call("GET", "/api/stats", token=None)
        self.assertEqual(status, 200, data)
        return h, data

    def assertError(self, result, status, code, field="__any__"):
        st, h, data = result
        self.assertEqual(st, status, data)
        self.assertEqual(data["error"]["code"], code)
        if field != "__any__":
            self.assertEqual(data["error"]["field"], field)
        self.assertEqual(h["cache-control"], "no-store")


class StatsApiTests(StatsApiCase):
    def test_play_counts_once_per_voter_per_game_per_day(self):
        st, h, data = self.play()
        self.assertEqual((st, data), (200, {"counted": True}))
        self.assertEqual(h["cache-control"], "no-store")
        self.assertEqual(self.play()[2], {"counted": False})
        self.assertEqual(self.play(voter=VOTER2)[2], {"counted": True})
        self.assertEqual(self.play(slug="star-hop")[2], {"counted": True})
        self.t += 2 * 3600  # next UTC day
        self.assertEqual(self.play()[2], {"counted": True})
        self.assertEqual(self.play()[2], {"counted": False})
        h, data = self.stats()
        self.assertEqual(data["games"]["old-game"], {"plays": 3, "plays7d": 3, "likes": 0})
        self.assertEqual(data["games"]["star-hop"], {"plays": 1, "plays7d": 1, "likes": 0})

    def test_plays7d_window(self):
        for d in range(10):
            self.play()
            if d % 2 == 0:
                self.play(voter=VOTER2)
            self.t += DAY
        self.t -= DAY
        self.assertEqual(self.stats()[1]["games"]["old-game"], {"plays": 15, "plays7d": 10, "likes": 0})
        self.t += 7 * DAY
        self.assertEqual(self.stats()[1]["games"]["old-game"], {"plays": 15, "plays7d": 0, "likes": 0})

    def test_like_unlike_idempotent(self):
        self.assertEqual(self.like()[2], {"liked": True, "likes": 1})
        self.assertEqual(self.like()[2], {"liked": True, "likes": 1})
        self.assertEqual(self.like(voter=VOTER2)[2], {"liked": True, "likes": 2})
        self.assertEqual(self.like(liked=False)[2], {"liked": False, "likes": 1})
        self.assertEqual(self.like(liked=False)[2], {"liked": False, "likes": 1})
        self.assertEqual(self.stats()[1]["games"]["old-game"]["likes"], 1)

    def test_stats_shape_and_cache_header(self):
        h, data = self.stats()
        self.assertEqual(data, {"games": {}, "generatedAt": "2026-11-13T22:10:00.000Z"})
        self.assertEqual(h["cache-control"], "public, max-age=60")
        self.assertTrue(h["content-type"].startswith("application/json"))

    def test_unknown_slug_and_bad_slug(self):
        for slug in ("nope-game", "Old-Game", "a--b", "x" * 49):
            self.assertError(self.play(slug=slug), 404, "unknown_game", "slug")
            self.assertError(self.like(slug=slug), 404, "unknown_game", "slug")
        self.assertError(self.post("/api/plays", {"voter": VOTER}), 400, "invalid_field", "slug")
        self.assertError(self.post("/api/plays", {"slug": 3, "voter": VOTER}), 400, "invalid_field", "slug")

    def test_bad_voter(self):
        for voter in ("A" * 32, "a" * 31, "a" * 33, "g" * 32, 12, None, "a" * 32 + "\n"):
            self.assertError(self.play(voter=voter), 400, "invalid_field", "voter")
        self.assertError(self.post("/api/plays", {"slug": "old-game"}), 400, "invalid_field", "voter")

    def test_liked_and_extra_fields(self):
        for liked in ("true", 1, None):
            self.assertError(self.like(liked=liked), 400, "invalid_field", "liked")
        self.assertError(self.post("/api/plays", {"slug": "old-game", "voter": VOTER, "liked": True}),
                         400, "invalid_field", "liked")
        self.assertError(self.post("/api/likes", {"slug": "old-game", "voter": VOTER, "liked": True, "x": 1}),
                         400, "invalid_field", "x")

    def test_content_type(self):
        for ctype in ("text/plain", "application/x-www-form-urlencoded", None):
            self.assertError(self.play(ctype=ctype), 400, "invalid_field", None)
        self.assertEqual(self.play(ctype="application/json; charset=utf-8")[2], {"counted": True})

    def test_oversize(self):
        big = json.dumps({"slug": "old-game", "voter": VOTER, "pad": "x" * 1100}).encode()
        self.assertError(self.post("/api/plays", big, raw=True), 413, "too_large")
        status, h, body = self.raw("POST", "/api/plays", body=b"{}", headers={
            "Content-Type": "application/json", "Content-Length": "1025"})
        self.assertEqual(status, 413)

    def test_non_object_json(self):
        for raw in (b"[]", b'"x"', b"null", b"5", b"{", b"", b"NaN", b"\xff"):
            self.assertError(self.post("/api/plays", raw, raw=True), 400, "invalid_field", None)

    def test_rate_limit_plays(self):
        for i in range(PLAYS_PER_DAY):
            self.assertEqual(self.play(voter=format(i, "032x"))[0], 200)
        self.assertError(self.play(voter=VOTER2), 429, "rate_limited")
        self.assertEqual(self.play(voter=VOTER2, ip="192.0.2.9")[0], 200)
        self.t += DAY
        self.assertEqual(self.play(voter=VOTER2)[0], 200)

    def test_rate_limit_likes_and_hashing(self):
        for i in range(LIKE_CHANGES_PER_DAY):
            self.assertEqual(self.like(liked=i % 2 == 0)[0], 200)
        self.assertError(self.like(), 429, "rate_limited")
        self.assertEqual(self.play()[0], 200)
        conn = sqlite3.connect(self.api.stats.db_path)
        keys = [r[0] for r in conn.execute("SELECT key FROM rate_limits")]
        conn.close()
        self.assertTrue(keys)
        for k in keys:
            self.assertRegex(k, r"^[0-9a-f]{64}$")

    def test_pruning(self):
        self.play()
        self.t += 3 * DAY
        self.play(voter=VOTER2)  # an hour has passed: prunes marks and rate rows older than 2 days
        conn = sqlite3.connect(self.api.stats.db_path)
        days = sorted(r[0] for r in conn.execute("SELECT day FROM play_marks"))
        rate_days = sorted(r[0] for r in conn.execute("SELECT day FROM rate_limits"))
        totals = conn.execute("SELECT SUM(count) FROM play_days").fetchone()[0]
        conn.close()
        self.assertEqual(days, ["2026-11-16"])
        self.assertEqual(rate_days, ["2026-11-16"])
        self.assertEqual(totals, 2)

    def test_methods(self):
        for method, path, allow in (("POST", "/api/stats", "GET"), ("GET", "/api/plays", "POST"),
                                    ("DELETE", "/api/likes", "POST")):
            st, h, data = self.call(method, path, token=None)
            self.assertEqual(st, 405)
            self.assertEqual(h["allow"], allow)

    def test_database_file_in_pending_dir(self):
        self.play()
        self.assertTrue(os.path.isfile(os.path.join(self.pending, STATS_DB_NAME)))


class StatsUnavailableTests(ApiServerCase):
    stats_db = ""

    def test_503_and_rest_still_works(self):
        for method, path, body in (("GET", "/api/stats", None),
                                   ("POST", "/api/plays", json.dumps({"slug": "old-game", "voter": VOTER}).encode()),
                                   ("POST", "/api/likes", b"{}")):
            st, h, data = self.call(method, path, token=None, body=body, headers={"Content-Type": "application/json"})
            self.assertEqual((st, data["error"]["code"]), (503, "stats_unavailable"))
        self.assertEqual(self.submit()[0], 201)


class StatsDbOptionTests(ApiServerCase):
    def test_stats_db_override(self):
        path = self.path("custom", "s.db")
        server, api = serve.make_server(self.site, 0, self.pending, None, stats_db=path)
        server.server_close()
        api.close()
        self.assertEqual(api.stats.db_path, os.path.abspath(path))


if __name__ == "__main__":
    unittest.main()
