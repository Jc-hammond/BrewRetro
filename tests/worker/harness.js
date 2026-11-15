// Shared harness for the site/_worker.js browser tests: a tiny runner, assertions, fakes for the
// Cloudflare bindings (KV, ASSETS) and builders for ROMs, PNGs and requests. run.js loads this
// module, hands it to every suite, then runs the registered tests.

// Cache-busted dynamic import so a reload always tests the current file.
export const W = await import(`../../site/_worker.js?v=${Date.now()}`);

// A browser drops Set-Cookie from every Response it builds (the Workers runtime keeps it), so
// Responses remember the Headers they were made with, where it survives; setCookieOf reads it.
const NativeResponse = globalThis.Response;
globalThis.Response = class extends NativeResponse {
  constructor(body, init) {
    super(body, init);
    this.builtHeaders = init && init.headers instanceof Headers ? init.headers : null;
  }
};
export const setCookieOf = (res) => (res.builtHeaders ? res.builtHeaders.get('Set-Cookie') : null);

// ---------------------------------------------------------------------------------------------
// Tiny runner
// ---------------------------------------------------------------------------------------------

export const tests = [];
export const test = (name, fn) => tests.push({ name, fn });

export class AssertionError extends Error {}
export function assert(cond, msg) { if (!cond) throw new AssertionError(msg || 'assertion failed'); }
export function eq(actual, expected, msg) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) throw new AssertionError(`${msg ? msg + ': ' : ''}expected ${e}, got ${a}`);
}

// ---------------------------------------------------------------------------------------------
// Fakes
// ---------------------------------------------------------------------------------------------

export const DAY_MS = 86400000;
export const T0 = Date.UTC(2026, 10, 13, 22, 10, 0); // 2026-11-13T22:10:00Z

export function makeClock(start = T0) {
  const c = { t: start, now: () => c.t };
  return c;
}

export class FakeKV {
  constructor(clock, pageSize = 1000) {
    this.clock = clock;
    this.pageSize = pageSize;
    this.map = new Map(); // key -> { value: string|ArrayBuffer, metadata, expiresAt }
    this.calls = [];
    this.failWith = null;
  }
  _live(key) {
    const e = this.map.get(key);
    if (!e) return null;
    if (e.expiresAt !== undefined && this.clock.now() >= e.expiresAt) { this.map.delete(key); return null; }
    return e;
  }
  _check(op, key) {
    this.calls.push([op, key]);
    if (this.failWith) throw this.failWith;
  }
  _convert(value, type) {
    if (value === null) return null;
    if (type === 'arrayBuffer') return typeof value === 'string' ? new TextEncoder().encode(value).buffer : value.slice(0);
    const text = typeof value === 'string' ? value : new TextDecoder().decode(value);
    if (type === 'json') return JSON.parse(text);
    return text;
  }
  async get(key, opts) {
    this._check('get', key);
    const type = typeof opts === 'string' ? opts : (opts && opts.type) || 'text';
    const e = this._live(key);
    return e ? this._convert(e.value, type) : null;
  }
  async getWithMetadata(key, opts) {
    this._check('getWithMetadata', key);
    const type = typeof opts === 'string' ? opts : (opts && opts.type) || 'text';
    const e = this._live(key);
    return e ? { value: this._convert(e.value, type), metadata: e.metadata ?? null } : { value: null, metadata: null };
  }
  async put(key, value, opts = {}) {
    this._check('put', key);
    let v = value;
    if (v instanceof ArrayBuffer) v = v.slice(0);
    else if (ArrayBuffer.isView(v)) v = v.buffer.slice(v.byteOffset, v.byteOffset + v.byteLength);
    else if (typeof v !== 'string') throw new TypeError('FakeKV: unsupported value type');
    const entry = { value: v };
    if (opts.metadata !== undefined) {
      const m = JSON.stringify(opts.metadata);
      if (new TextEncoder().encode(m).length > 1024) throw new Error('FakeKV: metadata over 1024 bytes');
      entry.metadata = JSON.parse(m);
    }
    if (opts.expirationTtl !== undefined) {
      if (opts.expirationTtl < 60) throw new Error('FakeKV: expirationTtl must be >= 60');
      entry.expiresAt = this.clock.now() + opts.expirationTtl * 1000;
      entry.ttl = opts.expirationTtl;
    }
    this.map.set(key, entry);
  }
  async delete(key) {
    this._check('delete', key);
    this.map.delete(key);
  }
  async list({ prefix = '', cursor, limit } = {}) {
    this._check('list', prefix);
    const names = [...this.map.keys()].filter((k) => k.startsWith(prefix) && this._live(k)).sort();
    const start = cursor ? Number(cursor) : 0;
    const size = Math.min(limit || 1000, this.pageSize);
    const slice = names.slice(start, start + size);
    const keys = slice.map((name) => {
      const e = this.map.get(name);
      const k = { name };
      if (e.metadata !== undefined) k.metadata = e.metadata;
      return k;
    });
    const end = start + slice.length;
    const complete = end >= names.length;
    return complete ? { keys, list_complete: true } : { keys, list_complete: false, cursor: String(end) };
  }
  keysWith(prefix) { return [...this.map.keys()].filter((k) => k.startsWith(prefix)); }
}

/** In-memory D1 stand-in. Only the exact statements exported from the worker's SQL block run. */
export class FakeD1 {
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
    return {
      days: new Map([...t.days].map(([k, v]) => [k, { ...v }])), marks: new Map(t.marks), likes: new Set(t.likes),
      rates: new Map(t.rates), usage: new Map([...t.usage].map(([k, v]) => [k, { ...v }])), created: t.created,
    };
  }
  _restore(s) { this.tables = s; }
  _need() { if (!this.tables) throw new Error('D1_ERROR: no such table'); return this.tables; }
  /** The usage_days row for a day, created with its defaults. */
  usageRow(day) {
    const t = this._need();
    if (!t.usage.has(day)) t.usage.set(day, { requests: 0, alerted: 0, emails: 0 });
    return t.usage.get(day);
  }
  _exec(sql, p) {
    this.log.push(sql);
    if (this.failWith) throw this.failWith;
    if (this.failOn === sql) throw new Error('D1_ERROR: injected failure');
    const res = (results, changes = 0) => ({ success: true, results, meta: { changes, duration: 0, last_row_id: 0 } });
    if (W.SQL_SCHEMA.includes(sql)) {
      if (!this.tables) this.tables = { days: new Map(), marks: new Map(), likes: new Set(), rates: new Map(), usage: new Map(), created: 0 };
      this.tables.created++;
      return res([], 0);
    }
    const t = this._need();
    for (const v of p) if (v === undefined) throw new Error('D1_TYPE_ERROR: undefined bound');
    const SQLX = W.SQL;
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
      case SQLX.usageAdd: {
        const row = this.usageRow(p[0]);
        row.requests += p[1];
        return res([{ requests: row.requests, alerted: row.alerted }], 1);
      }
      case SQLX.usageAlert: {
        const row = t.usage.get(p[0]);
        if (!row || row.alerted >= p[1]) return res([], 0);
        row.alerted = p[1];
        return res([], 1);
      }
      case SQLX.usageGet: {
        const row = t.usage.get(p[0]);
        return res(row ? [{ requests: row.requests }] : []);
      }
      case SQLX.emailCount: {
        const row = this.usageRow(p[0]);
        if (row.emails >= p[1]) return res([], 0);
        row.emails++;
        return res([], 1);
      }
      default:
        throw new Error('FakeD1: unknown SQL ' + sql);
    }
  }
  count(sql) { return this.log.filter((s) => s === sql).length; }
}

/**
 * A GitHub repository behind the REST endpoints the worker publishes and removes games with: refs,
 * commits, trees (kept as whole path -> blob maps; `sha: null` deletes a file), blobs, raw contents
 * and folder listings. Every request is recorded;
 * `intercept(method, path, body)` may answer one instead (a Response) or change state first.
 */
export class FakeGitHub {
  constructor({ repo = 'owner/repo', branch = 'main', files = {} } = {}) {
    this.repo = repo;
    this.branch = branch;
    this.blobs = new Map(); // sha -> Uint8Array
    this.trees = new Map(); // sha -> Map(path -> blob sha)
    this.commits = new Map(); // sha -> { tree, parents, message }
    this.requests = [];
    this.intercept = null;
    this.n = 0;
    const tree = this._tree(new Map(Object.entries(files).map(([path, data]) => [path, this._blob(data)])));
    this.refs = { [branch]: this._commit(tree, [], 'initial') };
    this.fetch = this.fetch.bind(this);
  }
  _sha() { return (++this.n).toString(16).padStart(40, '0'); }
  _blob(data) {
    const sha = this._sha();
    this.blobs.set(sha, typeof data === 'string' ? new TextEncoder().encode(data) : new Uint8Array(data));
    return sha;
  }
  _tree(map) { const sha = this._sha(); this.trees.set(sha, map); return sha; }
  _commit(tree, parents, message) { const sha = this._sha(); this.commits.set(sha, { tree, parents, message }); return sha; }
  get head() { return this.refs[this.branch]; }
  /** path -> bytes at a commit (default: the branch head). */
  files(commit = this.head) {
    return new Map([...this.trees.get(this.commits.get(commit).tree)].map(([path, sha]) => [path, this.blobs.get(sha)]));
  }
  text(path, commit) { const b = this.files(commit).get(path); return b ? new TextDecoder().decode(b) : null; }
  /** Another push to the branch, as if someone committed while a publish was running. */
  pushElsewhere(path = 'README.md', content = 'changed elsewhere') {
    const map = new Map(this.trees.get(this.commits.get(this.head).tree));
    map.set(path, this._blob(content));
    this.refs[this.branch] = this._commit(this._tree(map), [this.head], 'elsewhere');
  }
  async fetch(url, init = {}) {
    const u = new URL(url);
    const method = init.method || 'GET';
    const body = init.body === undefined ? undefined : JSON.parse(init.body);
    this.requests.push({ url: u.href, method, headers: init.headers || {}, body });
    const prefix = `/repos/${this.repo}`;
    assert(u.origin === 'https://api.github.com' && u.pathname.startsWith(prefix), 'GitHub URL ' + u.href);
    const path = u.pathname.slice(prefix.length);
    if (this.intercept) {
      const answer = await this.intercept(method, path, body);
      if (answer) return answer;
    }
    const reply = (status, obj) => new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json' } });
    const notFound = () => reply(404, { message: 'Not Found' });
    let m;
    if (method === 'GET' && (m = /^\/git\/ref\/heads\/(.+)$/.exec(path))) {
      return this.refs[m[1]] ? reply(200, { ref: `refs/heads/${m[1]}`, object: { sha: this.refs[m[1]], type: 'commit' } }) : notFound();
    }
    if (method === 'GET' && (m = /^\/git\/commits\/([0-9a-f]{40})$/.exec(path))) {
      const c = this.commits.get(m[1]);
      return c ? reply(200, { sha: m[1], tree: { sha: c.tree }, parents: c.parents.map((sha) => ({ sha })), message: c.message }) : notFound();
    }
    if (method === 'GET' && (m = /^\/contents\/(.+)$/.exec(path))) {
      const ref = u.searchParams.get('ref');
      if (!this.commits.has(ref)) return notFound();
      const files = this.files(ref);
      const want = decodeURIComponent(m[1]);
      if (files.has(want)) {
        assert(init.headers.Accept === 'application/vnd.github.raw+json', 'raw file reads');
        return new Response(files.get(want), { status: 200 });
      }
      // A folder lists its own entries, as GitHub does: files, and subfolders as type "dir".
      const children = new Map();
      for (const p of files.keys()) {
        if (!p.startsWith(want + '/')) continue;
        const name = p.slice(want.length + 1).split('/')[0];
        children.set(`${want}/${name}`, p === `${want}/${name}` ? 'file' : 'dir');
      }
      return children.size
        ? reply(200, [...children].map(([p, type]) => ({ name: p.slice(want.length + 1), path: p, type })))
        : notFound();
    }
    if (method === 'POST' && path === '/git/blobs') {
      assert(body.encoding === 'base64', 'base64 blobs');
      return reply(201, { sha: this._blob(Uint8Array.from(atob(body.content), (c) => c.charCodeAt(0))) });
    }
    if (method === 'POST' && path === '/git/trees') {
      if (!this.trees.has(body.base_tree)) return reply(422, { message: 'base_tree not found' });
      const map = new Map(this.trees.get(body.base_tree));
      for (const e of body.tree) {
        assert(e.mode === '100644' && e.type === 'blob', 'plain files');
        if (e.sha === null) { // a deletion: only of a file that is there
          if (!map.has(e.path)) return reply(422, { message: `${e.path} is not in the tree` });
          map.delete(e.path);
        } else {
          map.set(e.path, e.content !== undefined ? this._blob(e.content) : e.sha);
        }
      }
      return reply(201, { sha: this._tree(map) });
    }
    if (method === 'POST' && path === '/git/commits') {
      return reply(201, { sha: this._commit(body.tree, body.parents, body.message) });
    }
    if (method === 'PATCH' && (m = /^\/git\/refs\/heads\/(.+)$/.exec(path))) {
      assert(body.force === false, 'never a forced update');
      if (this.commits.get(body.sha).parents[0] !== this.refs[m[1]]) return reply(422, { message: 'Update is not a fast forward' });
      this.refs[m[1]] = body.sha;
      return reply(200, { ref: `refs/heads/${m[1]}`, object: { sha: body.sha } });
    }
    return notFound();
  }
}

export function makeCatalog(shas = []) {
  return { version: 1, games: shas.map((sha, i) => ({ slug: `g${i}`, title: `G${i}`, rom: { sha256: sha } })) };
}

export function makeAssets(catalog = makeCatalog()) {
  const assets = {
    requests: [],
    catalog,
    fail: false,
    async fetch(req) {
      assets.requests.push(req);
      const url = new URL(req.url);
      if (url.pathname === '/games.json') {
        if (assets.fail) return new Response('nope', { status: 500 });
        return new Response(JSON.stringify(assets.catalog), { headers: { 'Content-Type': 'application/json' } });
      }
      return new Response(`asset ${url.pathname}`, { status: 200, headers: { 'Content-Type': 'text/html' } });
    },
  };
  return assets;
}

export const ADMIN_TOKEN = 'test-admin-token-0123456789';
export const EMAIL_ENV = Object.freeze({
  EMAIL_API_TOKEN: 'test-email-api-token',
  EMAIL_API_URL: 'https://email.example/v1/send',
  ALERT_EMAIL_TO: 'owner@example.com',
  ALERT_EMAIL_FROM: 'Brew Retro <alerts@example.com>',
});

/** opts: clock, pageSize, catalog, discord (webhook set), email (EMAIL_ENV set), db (a FakeD1). */
export function makeEnv(opts = {}) {
  const clock = opts.clock || makeClock();
  const env = {
    SUBMISSIONS: new FakeKV(clock, opts.pageSize),
    ASSETS: makeAssets(opts.catalog),
    ADMIN_TOKEN,
  };
  if (opts.discord) env.DISCORD_WEBHOOK_URL = 'https://discord.example/api/webhooks/1/abc';
  if (opts.email) Object.assign(env, EMAIL_ENV);
  if (opts.db) env.DB = new FakeD1();
  return { env, clock };
}

export function makeCtx() {
  const ctx = { promises: [], waitUntil(p) { ctx.promises.push(p); } };
  return ctx;
}

// ---------------------------------------------------------------------------------------------
// Synthetic ROMs and PNGs
// ---------------------------------------------------------------------------------------------

function headerChecksum(b) {
  let x = 0;
  for (let i = 0x134; i <= 0x14C; i++) x = (x - b[i] - 1) & 0xFF;
  return x;
}

export function makeRom({ size = 32768, cgb = 0xC0, title = 'TESTGAME', seed = 1, sizeCode, logo = true, fixChecksum = true } = {}) {
  const b = new Uint8Array(size);
  if (logo) b.set(W.NINTENDO_LOGO, 0x104);
  for (let i = 0; i < title.length && i < 15; i++) b[0x134 + i] = title.charCodeAt(i);
  b[0x143] = cgb;
  b[0x148] = sizeCode !== undefined ? sizeCode : Math.log2(size / 32768);
  b[0x14D] = headerChecksum(b);
  if (!fixChecksum) b[0x14D] ^= 0xFF;
  // Vary the body so every seed has a distinct SHA-256.
  for (let i = 0; i < 4; i++) b[0x150 + i] = (seed >>> (8 * i)) & 0xFF;
  return b;
}

function u32be(n) { return [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255]; }

export function makePng({ width = 160, height = 144, padTo = 0, signature = true } = {}) {
  const bytes = [
    ...(signature ? [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A] : [0, 1, 2, 3, 4, 5, 6, 7]),
    ...u32be(13), 0x49, 0x48, 0x44, 0x52, ...u32be(width), ...u32be(height), 8, 6, 0, 0, 0, 0, 0, 0, 0,
    ...u32be(0), 0x49, 0x45, 0x4E, 0x44, 0xAE, 0x42, 0x60, 0x82,
  ];
  const out = new Uint8Array(Math.max(bytes.length, padTo));
  out.set(bytes);
  return out;
}

export function goodMeta(over = {}) {
  return Object.assign({
    title: 'Test Game',
    description: 'A test game.\nSecond line.',
    creatorName: 'Tester',
    creatorUrl: 'https://example.com/me',
    tags: ['arcade', 'shooter'],
    sourceUrl: 'https://example.com/src',
    license: 'MIT',
    concept: 'Shoot things.',
    verifiedOnChromatic: false,
    contactEmail: 'tester@example.com',
    confirmOriginal: true,
  }, over);
}

// ---------------------------------------------------------------------------------------------
// Requests. Browsers drop Content-Length from Request headers, so the worker receives a
// Request-shaped object: real body parsing, but a standalone Headers we control.
// ---------------------------------------------------------------------------------------------

export const ORIGIN = 'https://hub.example';

export function fakeRequest(real, headers) {
  return {
    url: real.url,
    method: real.method,
    headers,
    formData: () => real.formData(),
    arrayBuffer: () => real.arrayBuffer(),
    text: () => real.text(),
  };
}

export async function submitRequest({ rom = makeRom(), cover = makePng(), meta = goodMeta(), website, ip = '203.0.113.7',
  omit = [], contentLength, rawMeta, admin = false } = {}) {
  const fd = new FormData();
  if (!omit.includes('rom')) fd.append('rom', rom instanceof Uint8Array ? new Blob([rom]) : rom, 'game.gbc');
  if (!omit.includes('cover')) fd.append('cover', cover instanceof Uint8Array ? new Blob([cover], { type: 'image/png' }) : cover, 'cover.png');
  if (!omit.includes('meta')) fd.append('meta', rawMeta !== undefined ? rawMeta : JSON.stringify(meta));
  if (website !== undefined) fd.append('website', website);
  const encoded = new Request(ORIGIN + '/api/submissions', { method: 'POST', body: fd });
  const body = await encoded.arrayBuffer();
  const ctype = encoded.headers.get('Content-Type');
  const real = new Request(ORIGIN + (admin ? '/api/admin/submissions' : '/api/submissions'), { method: 'POST', body, headers: { 'Content-Type': ctype } });
  const headers = new Headers({ 'Content-Type': ctype });
  if (contentLength !== null) headers.set('Content-Length', String(contentLength !== undefined ? contentLength : body.byteLength));
  if (ip) headers.set('CF-Connecting-IP', ip);
  if (admin) headers.set('Authorization', `Bearer ${ADMIN_TOKEN}`); // POST /api/admin/submissions
  return fakeRequest(real, headers);
}

export function rawPost(path, body, headersInit) {
  const real = new Request(ORIGIN + path, { method: 'POST', body, headers: headersInit });
  const headers = new Headers(headersInit);
  headers.set('Content-Length', String(typeof body === 'string' ? new TextEncoder().encode(body).length : body.byteLength));
  return fakeRequest(real, headers);
}

export function adminRequest(path, { method = 'GET', token = ADMIN_TOKEN, auth, json } = {}) {
  const headers = {};
  if (auth !== undefined) headers.Authorization = auth;
  else if (token !== null) headers.Authorization = `Bearer ${token}`;
  if (json === undefined) return new Request(ORIGIN + path, { method, headers });
  headers['Content-Type'] = 'application/json';
  return rawPost(path, typeof json === 'string' ? json : JSON.stringify(json), headers);
}

/** A JSON POST from a client address, with Content-Length set (or `contentLength`, or none for null). */
export function jsonPost(path, body, { ip = '203.0.113.7', contentType = 'application/json', contentLength } = {}) {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  const headers = {};
  if (contentType !== null) headers['Content-Type'] = contentType;
  if (ip) headers['CF-Connecting-IP'] = ip;
  const req = rawPost(path, text, headers);
  if (contentLength === null) req.headers.delete('Content-Length');
  else if (contentLength !== undefined) req.headers.set('Content-Length', String(contentLength));
  return req;
}

/**
 * A request as the admin page sends it: the sign-in cookie, the page's own Origin (or `origin`,
 * null for none), on `host` (default the test origin's).
 */
export function cookieRequest(path, { method = 'GET', cookie, origin, host, json } = {}) {
  const base = host ? `https://${host}` : ORIGIN;
  const headers = {};
  if (cookie !== undefined) headers.Cookie = `${W.SESSION_COOKIE}=${cookie}`;
  const sendOrigin = origin === undefined ? base : origin;
  if (sendOrigin !== null) headers.Origin = sendOrigin;
  if (json === undefined) return fakeRequest(new Request(base + path, { method }), new Headers(headers));
  headers['Content-Type'] = 'application/json';
  const text = typeof json === 'string' ? json : JSON.stringify(json);
  const req = fakeRequest(new Request(base + path, { method, body: text }), new Headers(headers));
  req.headers.set('Content-Length', String(new TextEncoder().encode(text).length));
  return req;
}

/**
 * `wordLists` replaces the real moderation lists for one call (the worker's test-only hook).
 * `random` drives the usage sample; by default nothing is sampled.
 */
export async function call(req, env, { ctx = makeCtx(), clock, fetchFn, wordLists, random = () => 1 } = {}) {
  const deps = { random };
  if (clock) deps.now = clock.now;
  if (wordLists) deps.wordLists = wordLists;
  deps.fetch = fetchFn || (async () => { throw new Error('unexpected outbound fetch'); });
  const res = await W.handle(req, env, ctx, deps);
  let body = null;
  const ct = res.headers.get('Content-Type') || '';
  if (ct.startsWith('application/json')) body = await res.json();
  return { res, body, status: res.status, ctx };
}

export function expectError(r, status, code, field) {
  eq(r.status, status, 'status');
  assert(r.body && r.body.error, 'error body missing: ' + JSON.stringify(r.body));
  eq(r.body.error.code, code, 'error code');
  if (field !== undefined) eq(r.body.error.field, field, 'error field');
  assert(typeof r.body.error.message === 'string' && r.body.error.message.length > 0, 'error message');
  assert('field' in r.body.error, 'error.field present');
  eq(r.res.headers.get('Cache-Control'), 'no-store', 'no-store');
  eq(r.res.headers.get('X-Content-Type-Options'), 'nosniff', 'nosniff');
  assert(!r.res.headers.has('Access-Control-Allow-Origin'), 'no CORS');
}

export async function submitOk(env, clock, opts = {}, callOpts = {}) {
  const r = await call(await submitRequest(opts), env, Object.assign({ clock }, callOpts));
  eq(r.status, 201, 'submit status ' + JSON.stringify(r.body));
  assert(W.isValidId(r.body.id), 'id pattern');
  return r;
}

// Capture console.error during tests that are expected to log.
export async function withQuietConsole(fn) {
  const orig = console.error;
  const logged = [];
  console.error = (...args) => logged.push(args);
  try { await fn(); } finally { console.error = orig; }
  return logged;
}
