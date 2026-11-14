// The stats routes on a fake D1 that runs the worker's own SQL strings semantically, and a
// fake Cache API. tests/test_statsdb.py proves the same SQL on real SQLite.

export default function register({
  W, test, assert, eq, DAY_MS, makeClock, makeEnv, makeCtx, ORIGIN, submitRequest, call,
  expectError, withQuietConsole,
}) {
  const SQLX = W.SQL;

  /** In-memory D1 stand-in. Only the exact statements exported from the worker's SQL block run. */
  class FakeD1 {
    constructor() {
      this.tables = null; // null until the schema has run
      this.log = []; // every executed SQL string
      this.batches = 0;
      this.failWith = null;
      this.failOn = null; // SQL string that throws
    }
    prepare(sql) {
      const db = this;
      const make = (params) => ({
        sql,
        params,
        bind: (...args) => make(args),
        run: async () => db._single(sql, params),
        all: async () => db._single(sql, params),
        first: async (col) => {
          const r = await db._single(sql, params);
          const row = r.results && r.results.length ? r.results[0] : null;
          if (row === null) return null;
          return col === undefined ? row : row[col];
        },
      });
      return make([]);
    }
    async batch(stmts) {
      this.batches++;
      const snapshot = this._snapshot();
      try {
        return stmts.map((s) => this._exec(s.sql, s.params));
      } catch (err) {
        this._restore(snapshot);
        throw err;
      }
    }
    async _single(sql, params) { return this._exec(sql, params); }
    _snapshot() {
      if (!this.tables) return null;
      const t = this.tables;
      return { days: new Map([...t.days].map(([k, v]) => [k, { ...v }])), marks: new Map(t.marks), likes: new Set(t.likes), rates: new Map(t.rates), created: this.tables.created };
    }
    _restore(s) { this.tables = s; }
    _need() { if (!this.tables) throw new Error('D1_ERROR: no such table'); return this.tables; }
    _exec(sql, p) {
      this.log.push(sql);
      if (this.failWith) throw this.failWith;
      if (this.failOn === sql) throw new Error('D1_ERROR: injected failure');
      const res = (results, changes = 0) => ({ success: true, results, meta: { changes, duration: 0, last_row_id: 0 } });
      if (W.SQL_SCHEMA.includes(sql)) {
        if (!this.tables) this.tables = { days: new Map(), marks: new Map(), likes: new Set(), rates: new Map(), created: 0 };
        this.tables.created++;
        return res([], 0);
      }
      const t = this._need();
      for (const v of p) if (v === undefined) throw new Error('D1_TYPE_ERROR: undefined bound');
      switch (sql) {
        case SQLX.rateGet: {
          const k = `${p[0]}|${p[1]}|${p[2]}`;
          return res(t.rates.has(k) ? [{ count: t.rates.get(k) }] : []);
        }
        case SQLX.rateBump: {
          const k = `${p[0]}|${p[1]}|${p[2]}`;
          t.rates.set(k, (t.rates.get(k) || 0) + 1);
          return res([], 1);
        }
        case SQLX.markInsert: {
          const k = `${p[0]}|${p[1]}|${p[2]}`; // slug, voter, day
          if (t.marks.has(k)) return res([], 0);
          t.marks.set(k, p[3]);
          return res([], 1);
        }
        case SQLX.playBump: {
          const [slug, day, voter, nonce] = p;
          if (t.marks.get(`${slug}|${voter}|${day}`) !== nonce) return res([], 0);
          const k = `${slug}|${day}`;
          const row = t.days.get(k) || { slug, day, count: 0 };
          row.count++;
          t.days.set(k, row);
          return res([], 1);
        }
        case SQLX.likeAdd: {
          const k = `${p[0]}|${p[1]}`;
          if (t.likes.has(k)) return res([], 0);
          t.likes.add(k);
          return res([], 1);
        }
        case SQLX.likeRemove: {
          const k = `${p[0]}|${p[1]}`;
          return res([], t.likes.delete(k) ? 1 : 0);
        }
        case SQLX.likeCount: {
          let n = 0;
          for (const k of t.likes) if (k.split('|')[0] === p[0]) n++;
          return res([{ likes: n }]);
        }
        case SQLX.statsPlays: {
          const by = new Map();
          for (const r of t.days.values()) {
            const e = by.get(r.slug) || { slug: r.slug, plays: 0, plays7d: 0 };
            e.plays += r.count;
            if (r.day >= p[0]) e.plays7d += r.count;
            by.set(r.slug, e);
          }
          return res([...by.values()]);
        }
        case SQLX.statsLikes: {
          const by = new Map();
          for (const k of t.likes) { const s = k.split('|')[0]; by.set(s, (by.get(s) || 0) + 1); }
          return res([...by].map(([slug, likes]) => ({ slug, likes })));
        }
        case SQLX.pruneMarks: {
          let n = 0;
          for (const k of [...t.marks.keys()]) if (k.split('|')[2] < p[0]) { t.marks.delete(k); n++; }
          return res([], n);
        }
        case SQLX.pruneRates: {
          let n = 0;
          for (const k of [...t.rates.keys()]) if (k.split('|')[0] < p[0]) { t.rates.delete(k); n++; }
          return res([], n);
        }
        default:
          throw new Error('FakeD1: unknown SQL ' + sql);
      }
    }
    count(sql) { return this.log.filter((s) => s === sql).length; }
  }

  const SLUGS = ['meteor-mayhem', 'star-hop', 'tile-tumble'];
  const VOTER = 'a'.repeat(32);
  const VOTER2 = '0123456789abcdef0123456789abcdef';

  function statsEnv({ clock = makeClock(), db = new FakeD1(), noDb = false } = {}) {
    W.resetStatsState();
    const catalog = { version: 1, games: SLUGS.map((slug) => ({ slug, title: slug, rom: { sha256: '0'.repeat(64) } })) };
    const { env } = makeEnv({ clock, catalog });
    if (!noDb) env.DB = db;
    return { env, clock, db };
  }

  /** A POST with a real streaming body and headers we control (browsers hide Content-Length). */
  function statsPost(path, body, { ip = '198.51.100.4', ctype = 'application/json', contentLength, raw = false } = {}) {
    const text = raw ? body : JSON.stringify(body);
    const real = new Request(ORIGIN + path, { method: 'POST', body: text });
    const headers = new Headers();
    if (ctype !== null) headers.set('Content-Type', ctype);
    const len = typeof text === 'string' ? new TextEncoder().encode(text).length : text.byteLength;
    if (contentLength !== null) headers.set('Content-Length', String(contentLength !== undefined ? contentLength : len));
    if (ip) headers.set('CF-Connecting-IP', ip);
    return { url: real.url, method: 'POST', headers, get body() { return real.body; }, arrayBuffer: () => real.arrayBuffer(), text: () => real.text() };
  }

  async function statsCall(req, env, { clock, ctx = makeCtx(), cache = null } = {}) {
    const deps = { cache, fetch: async () => { throw new Error('unexpected outbound fetch'); } };
    if (clock) deps.now = clock.now;
    const res = await W.handle(req, env, ctx, deps);
    const ct = res.headers.get('Content-Type') || '';
    const body = ct.startsWith('application/json') ? await res.clone().json() : null;
    return { res, body, status: res.status, ctx };
  }

  const play = (env, clock, { slug = 'meteor-mayhem', voter = VOTER, ip, ctx } = {}) =>
    statsCall(statsPost('/api/plays', { slug, voter }, { ip }), env, { clock, ctx });
  const like = (env, clock, { slug = 'meteor-mayhem', voter = VOTER, liked = true, ip } = {}) =>
    statsCall(statsPost('/api/likes', { slug, voter, liked }, { ip }), env, { clock });
  const getStats = (env, clock, opts = {}) => statsCall(new Request(ORIGIN + '/api/stats'), env, Object.assign({ clock }, opts));
  class FakeCache {
    constructor() { this.map = new Map(); this.puts = 0; this.failMatch = false; this.failPut = false; }
    async match(req) {
      if (this.failMatch) throw new Error('cache down');
      assert(req.method === 'GET', 'GET key');
      const r = this.map.get(req.url);
      return r ? r.clone() : undefined;
    }
    async put(req, res) {
      this.puts++;
      if (this.failPut) throw new Error('cache full');
      assert(req.method === 'GET', 'GET key');
      this.map.set(req.url, res.clone());
    }
  }

  test('stats SQL block: one-line single-quoted-safe statements with ?N parameters', () => {
    const all = [...W.SQL_SCHEMA, ...Object.values(W.SQL)];
    assert(all.length >= 15, 'statement count');
    for (const s of all) {
      assert(!/[\n']/.test(s), 'single line, no quotes: ' + s);
      assert(!/\?(?!\d)/.test(s), 'only numbered parameters: ' + s);
    }
  });

  test('plays: one count per voter per game per UTC day, again the next day', async () => {
    const { env, clock, db } = statsEnv();
    eq((await play(env, clock)).body, { counted: true });
    const second = await play(env, clock);
    eq(second.status, 200);
    eq(second.body, { counted: false });
    eq(second.res.headers.get('Cache-Control'), 'no-store');
    eq((await play(env, clock, { voter: VOTER2 })).body, { counted: true }, 'other voter');
    eq((await play(env, clock, { slug: 'star-hop' })).body, { counted: true }, 'other game');
    clock.t += 2 * 3600 * 1000; // 00:10 next UTC day
    eq((await play(env, clock)).body, { counted: true }, 'next day');
    eq((await play(env, clock)).body, { counted: false });
    const s = await getStats(env, clock);
    eq(s.body.games['meteor-mayhem'], { plays: 3, plays7d: 3, likes: 0 });
    eq(s.body.games['star-hop'], { plays: 1, plays7d: 1, likes: 0 });
    eq(db.tables.days.get('meteor-mayhem|2026-11-13').count, 2);
  });

  test('plays: two concurrent identical requests count once', async () => {
    const { env, clock } = statsEnv();
    const [a, b] = await Promise.all([play(env, clock), play(env, clock)]);
    eq([a.body.counted, b.body.counted].sort(), [false, true]);
    eq((await getStats(env, clock)).body.games['meteor-mayhem'].plays, 1);
  });

  test('plays7d covers the last 7 UTC days including today, across 10 days', async () => {
    const { env, clock } = statsEnv();
    for (let d = 0; d < 10; d++) {
      await play(env, clock);
      if (d % 2 === 0) await play(env, clock, { voter: VOTER2 });
      clock.t += DAY_MS;
    }
    clock.t -= DAY_MS; // back on day 9 (the last day played)
    // Days 0..9: voter A every day (10), voter B on days 0,2,4,6,8 (5). Window = days 3..9: A 7 + B (4,6,8) 3.
    const s = await getStats(env, clock);
    eq(s.body.games['meteor-mayhem'], { plays: 15, plays7d: 10, likes: 0 });
    clock.t += 7 * DAY_MS; // a week after the last play: nothing in the window
    W.resetStatsState();
    eq((await getStats(env, clock)).body.games['meteor-mayhem'], { plays: 15, plays7d: 0, likes: 0 });
  });

  test('likes: like twice counts once, unlike twice is harmless, totals per game', async () => {
    const { env, clock } = statsEnv();
    eq((await like(env, clock)).body, { liked: true, likes: 1 });
    eq((await like(env, clock)).body, { liked: true, likes: 1 }, 'idempotent');
    eq((await like(env, clock, { voter: VOTER2 })).body, { liked: true, likes: 2 });
    eq((await like(env, clock, { slug: 'star-hop' })).body, { liked: true, likes: 1 });
    const un = await like(env, clock, { liked: false });
    eq(un.body, { liked: false, likes: 1 });
    eq(un.res.headers.get('Cache-Control'), 'no-store');
    eq((await like(env, clock, { liked: false })).body, { liked: false, likes: 1 }, 'unlike idempotent');
    const s = await getStats(env, clock);
    eq(s.body.games['meteor-mayhem'], { plays: 0, plays7d: 0, likes: 1 });
    eq(s.body.games['star-hop'], { plays: 0, plays7d: 0, likes: 1 });
  });

  test('unknown slug -> 404 unknown_game (pattern or catalog); missing/non-text slug -> 400', async () => {
    const { env, clock, db } = statsEnv();
    for (const slug of ['nope-game', 'Meteor-Mayhem', 'a--b', 'x'.repeat(49), '../games']) {
      const r = await statsCall(statsPost('/api/plays', { slug, voter: VOTER }), env, { clock });
      expectError(r, 404, 'unknown_game', 'slug');
      const l = await statsCall(statsPost('/api/likes', { slug, voter: VOTER, liked: true }), env, { clock });
      expectError(l, 404, 'unknown_game', 'slug');
    }
    expectError(await statsCall(statsPost('/api/plays', { voter: VOTER }), env, { clock }), 400, 'invalid_field', 'slug');
    expectError(await statsCall(statsPost('/api/plays', { slug: 5, voter: VOTER }), env, { clock }), 400, 'invalid_field', 'slug');
    eq(db.tables && db.tables.days.size || 0, 0, 'nothing written');
  });

  test('bad voter -> 400 invalid_field voter', async () => {
    const { env, clock } = statsEnv();
    for (const voter of [undefined, 'A'.repeat(32), 'a'.repeat(31), 'a'.repeat(33), 'g'.repeat(32), 12, null, ` ${'a'.repeat(31)}`]) {
      const body = { slug: 'meteor-mayhem' };
      if (voter !== undefined) body.voter = voter;
      expectError(await statsCall(statsPost('/api/plays', body), env, { clock }), 400, 'invalid_field', 'voter');
    }
  });

  test('likes: liked must be a boolean; unknown extra fields rejected', async () => {
    const { env, clock } = statsEnv();
    for (const liked of [undefined, 'true', 1, null]) {
      const body = { slug: 'meteor-mayhem', voter: VOTER };
      if (liked !== undefined) body.liked = liked;
      expectError(await statsCall(statsPost('/api/likes', body), env, { clock }), 400, 'invalid_field', 'liked');
    }
    expectError(await statsCall(statsPost('/api/plays', { slug: 'meteor-mayhem', voter: VOTER, liked: true }), env, { clock }), 400, 'invalid_field', 'liked');
    expectError(await statsCall(statsPost('/api/likes', { slug: 'meteor-mayhem', voter: VOTER, liked: true, x: 1 }), env, { clock }), 400, 'invalid_field', 'x');
  });

  test('wrong or missing Content-Type -> 400 invalid_field', async () => {
    const { env, clock } = statsEnv();
    for (const ctype of ['text/plain', 'application/x-www-form-urlencoded', 'application/jsonx', null]) {
      expectError(await statsCall(statsPost('/api/plays', { slug: 'meteor-mayhem', voter: VOTER }, { ctype }), env, { clock }), 400, 'invalid_field', null);
    }
    eq((await statsCall(statsPost('/api/plays', { slug: 'meteor-mayhem', voter: VOTER }, { ctype: 'Application/JSON; charset=utf-8' }), env, { clock })).body, { counted: true });
  });

  test('oversize body -> 413 too_large (declared, undeclared, or longer than declared)', async () => {
    const { env, clock } = statsEnv();
    const big = JSON.stringify({ slug: 'meteor-mayhem', voter: VOTER, pad: 'x'.repeat(1100) });
    expectError(await statsCall(statsPost('/api/plays', big, { raw: true }), env, { clock }), 413, 'too_large');
    expectError(await statsCall(statsPost('/api/plays', big, { raw: true, contentLength: null }), env, { clock }), 413, 'too_large');
    expectError(await statsCall(statsPost('/api/plays', big, { raw: true, contentLength: 100 }), env, { clock }), 413, 'too_large');
    expectError(await statsCall(statsPost('/api/plays', '{}', { raw: true, contentLength: 'abc' }), env, { clock }), 413, 'too_large');
    // Exactly 1024 bytes is allowed (it then fails on the unknown field, not on size).
    const base = JSON.stringify({ slug: 'meteor-mayhem', voter: VOTER, pad: '' });
    const exact = JSON.stringify({ slug: 'meteor-mayhem', voter: VOTER, pad: 'y'.repeat(1024 - base.length) });
    eq(exact.length, 1024);
    expectError(await statsCall(statsPost('/api/plays', exact, { raw: true }), env, { clock }), 400, 'invalid_field', 'pad');
    // Small body without Content-Length is fine.
    eq((await statsCall(statsPost('/api/plays', { slug: 'meteor-mayhem', voter: VOTER }, { contentLength: null }), env, { clock })).body, { counted: true });
  });

  test('non-object or invalid JSON -> 400 invalid_field', async () => {
    const { env, clock } = statsEnv();
    for (const raw of ['[]', '"x"', 'null', '5', 'true', '{', '', '{"slug":"meteor-mayhem",}']) {
      expectError(await statsCall(statsPost('/api/plays', raw, { raw: true }), env, { clock }), 400, 'invalid_field', null);
    }
  });

  test('rate limit: 300 plays per client per UTC day, then 429; other clients and next day unaffected', async () => {
    const { env, clock, db } = statsEnv();
    for (let i = 0; i < W.PLAYS_PER_DAY; i++) {
      const r = await play(env, clock, { voter: i.toString(16).padStart(32, '0') });
      eq(r.status, 200, 'play ' + i);
    }
    expectError(await play(env, clock, { voter: VOTER2 }), 429, 'rate_limited');
    eq((await play(env, clock, { voter: VOTER2, ip: '192.0.2.99' })).status, 200, 'other client');
    // Stored hashed, never the raw IP.
    for (const k of db.tables.rates.keys()) assert(!k.includes('198.51.100.4') && /\|[0-9a-f]{64}\|/.test(k), 'hashed key ' + k);
    clock.t += DAY_MS;
    eq((await play(env, clock, { voter: VOTER2 })).status, 200, 'next day');
  });

  test('rate limit: 60 like changes per client per UTC day, then 429; separate from plays', async () => {
    const { env, clock } = statsEnv();
    for (let i = 0; i < W.LIKE_CHANGES_PER_DAY; i++) eq((await like(env, clock, { liked: i % 2 === 0 })).status, 200, 'like ' + i);
    expectError(await like(env, clock), 429, 'rate_limited');
    eq((await play(env, clock)).status, 200, 'plays have their own budget');
    eq((await like(env, clock, { ip: '192.0.2.1' })).status, 200, 'other client');
  });

  test('stats_unavailable (503) on every stats route when DB is missing; nothing else affected', async () => {
    const { env, clock } = statsEnv({ noDb: true });
    expectError(await getStats(env, clock), 503, 'stats_unavailable');
    expectError(await play(env, clock), 503, 'stats_unavailable');
    expectError(await like(env, clock), 503, 'stats_unavailable');
    const sub = await call(await submitRequest(), env, { clock });
    eq(sub.status, 201, 'submissions still work');
    const page = await W.handle(new Request(ORIGIN + '/index.html'), env, makeCtx(), {});
    eq(page.status, 200);
  });

  test('stats routes: wrong method -> 405 with Allow', async () => {
    const { env, clock } = statsEnv();
    for (const [path, method, allow] of [['/api/stats', 'POST', 'GET'], ['/api/plays', 'GET', 'POST'], ['/api/likes', 'PUT', 'POST'], ['/api/stats', 'DELETE', 'GET']]) {
      const r = await statsCall(new Request(ORIGIN + path, { method }), env, { clock });
      expectError(r, 405, 'method_not_allowed');
      eq(r.res.headers.get('Allow'), allow);
    }
  });

  test('GET /api/stats: shape, generatedAt, public max-age=60, empty when no activity', async () => {
    const { env, clock } = statsEnv();
    const empty = await getStats(env, clock);
    eq(empty.status, 200);
    eq(empty.body, { games: {}, generatedAt: '2026-11-13T22:10:00.000Z' });
    eq(empty.res.headers.get('Cache-Control'), 'public, max-age=60');
    assert(empty.res.headers.get('Content-Type').startsWith('application/json'));
    eq(empty.res.headers.get('X-Content-Type-Options'), 'nosniff');
  });

  test('GET /api/stats is one batch of the aggregate pair', async () => {
    const { env, clock, db } = statsEnv();
    await getStats(env, clock); // schema + stats
    const before = db.batches;
    db.log.length = 0;
    await getStats(env, clock);
    eq(db.batches - before, 1);
    eq(db.log, [W.SQL.statsPlays, W.SQL.statsLikes]);
  });
  test('GET /api/stats uses the cache: put via waitUntil, then served without D1, query ignored', async () => {
    const { env, clock, db } = statsEnv();
    const cache = new FakeCache();
    const first = await getStats(env, clock, { cache });
    await Promise.all(first.ctx.promises);
    eq(cache.puts, 1);
    assert([...cache.map.keys()][0] === ORIGIN + '/api/stats', 'key without query');
    const batches = db.batches;
    const second = await statsCall(new Request(ORIGIN + '/api/stats?bust=1'), env, { clock, cache });
    eq(second.status, 200);
    eq(second.body, first.body);
    eq(db.batches, batches, 'no D1 access on a hit');
  });

  test('GET /api/stats: cache failures never fail the request', async () => {
    const { env, clock } = statsEnv();
    const cache = new FakeCache();
    cache.failMatch = true;
    cache.failPut = true;
    let r;
    const logged = await withQuietConsole(async () => {
      r = await getStats(env, clock, { cache });
      await Promise.all(r.ctx.promises);
    });
    eq(r.status, 200);
    assert(logged.length >= 2, 'cache errors logged');
  });

  test('pruning: scheduled via ctx.waitUntil at most once per hour, removes rows older than 2 days', async () => {
    const { env, clock, db } = statsEnv();
    await play(env, clock); // 2026-11-13; prune runs (nothing old)
    clock.t += 3 * DAY_MS; // 2026-11-16
    const ctx = makeCtx();
    await play(env, clock, { ctx });
    eq(ctx.promises.length, 1, 'prune scheduled');
    await Promise.all(ctx.promises);
    assert(![...db.tables.marks.keys()].some((k) => k.endsWith('|2026-11-13')), 'old mark pruned');
    assert(![...db.tables.rates.keys()].some((k) => k.startsWith('2026-11-13|')), 'old rate row pruned');
    assert(db.tables.marks.has(`meteor-mayhem|${VOTER}|2026-11-16`), 'today kept');
    eq(db.tables.days.get('meteor-mayhem|2026-11-13').count, 1, 'daily totals are never pruned');
    const ctx2 = makeCtx();
    clock.t += 30 * 60 * 1000;
    await play(env, clock, { voter: VOTER2, ctx: ctx2 });
    eq(ctx2.promises.length, 0, 'not again within the hour');
    clock.t += 31 * 60 * 1000; // 61 minutes after the last prune
    await like(env, clock);
    eq(db.count(W.SQL.pruneMarks), 3, 'like requests prune too');
  });

  test('schema: created once per DB binding, retried after a failure', async () => {
    const { env, clock, db } = statsEnv();
    await play(env, clock);
    await like(env, clock);
    await getStats(env, clock);
    eq(db.count(W.SQL_SCHEMA[0]), 1);
    const db2 = new FakeD1();
    db2.failWith = new Error('D1_ERROR: boom');
    env.DB = db2;
    let r;
    await withQuietConsole(async () => { r = await getStats(env, clock); });
    expectError(r, 500, 'internal');
    db2.failWith = null;
    eq((await getStats(env, clock)).status, 200, 'retried');
    eq(db2.tables.created, W.SQL_SCHEMA.length);
  });

  test('D1 failure -> 500 internal, logged, details not leaked; batch rolled back', async () => {
    const { env, clock, db } = statsEnv();
    await play(env, clock);
    db.failOn = W.SQL.rateBump;
    let r;
    const logged = await withQuietConsole(async () => { r = await play(env, clock, { voter: VOTER2 }); });
    expectError(r, 500, 'internal', null);
    assert(!JSON.stringify(r.body).includes('D1'), 'no leak');
    assert(logged.length >= 1, 'logged');
    assert(!db.tables.marks.has(`meteor-mayhem|${VOTER2}|2026-11-13`), 'mark rolled back');
    db.failOn = null;
    eq((await play(env, clock, { voter: VOTER2 })).body, { counted: true }, 'counts once it works again');
  });

  test('slug set is read from games.json once per 60 s', async () => {
    const { env, clock } = statsEnv();
    const gj = () => env.ASSETS.requests.filter((q) => new URL(q.url).pathname === '/games.json').length;
    await play(env, clock);
    await like(env, clock);
    eq(gj(), 1);
    clock.t += 59 * 1000;
    await play(env, clock, { voter: VOTER2 });
    eq(gj(), 1);
    clock.t += 2000;
    env.ASSETS.catalog = { version: 1, games: [{ slug: 'brand-new' }] };
    eq((await play(env, clock, { slug: 'brand-new' })).body, { counted: true }, 'new game visible after 60 s');
    eq(gj(), 2);
  });
}
