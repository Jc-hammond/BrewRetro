// Shared harness for the site/_worker.js browser tests: a tiny runner, assertions, fakes for the
// Cloudflare bindings (KV, ASSETS) and builders for ROMs, PNGs and requests. run.js loads this
// module, hands it to every suite, then runs the registered tests.

// Cache-busted dynamic import so a reload always tests the current file.
export const W = await import(`../../site/_worker.js?v=${Date.now()}`);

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

export function makeEnv(opts = {}) {
  const clock = opts.clock || makeClock();
  const env = {
    SUBMISSIONS: new FakeKV(clock, opts.pageSize),
    ASSETS: makeAssets(opts.catalog),
    ADMIN_TOKEN,
  };
  if (opts.discord) env.DISCORD_WEBHOOK_URL = 'https://discord.example/api/webhooks/1/abc';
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
  omit = [], contentLength, rawMeta } = {}) {
  const fd = new FormData();
  if (!omit.includes('rom')) fd.append('rom', rom instanceof Uint8Array ? new Blob([rom]) : rom, 'game.gbc');
  if (!omit.includes('cover')) fd.append('cover', cover instanceof Uint8Array ? new Blob([cover], { type: 'image/png' }) : cover, 'cover.png');
  if (!omit.includes('meta')) fd.append('meta', rawMeta !== undefined ? rawMeta : JSON.stringify(meta));
  if (website !== undefined) fd.append('website', website);
  const encoded = new Request(ORIGIN + '/api/submissions', { method: 'POST', body: fd });
  const body = await encoded.arrayBuffer();
  const ctype = encoded.headers.get('Content-Type');
  const real = new Request(ORIGIN + '/api/submissions', { method: 'POST', body, headers: { 'Content-Type': ctype } });
  const headers = new Headers({ 'Content-Type': ctype });
  if (contentLength !== null) headers.set('Content-Length', String(contentLength !== undefined ? contentLength : body.byteLength));
  if (ip) headers.set('CF-Connecting-IP', ip);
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

/** `wordLists` replaces the real moderation lists for one call (the worker's test-only hook). */
export async function call(req, env, { ctx = makeCtx(), clock, fetchFn, wordLists } = {}) {
  const deps = {};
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
