// The admin page's sign-in: /api/admin/session, the brew_admin cookie (signature, expiry, token
// rotation), the Origin rule for cookie-only changes, and ADMIN_HOST. tests/test_admin_session.py
// runs the same rules against tools/localapi.py; both check the session vector in admin-cases.json.

const CASES = await (await fetch(new URL(`../admin-cases.json?v=${Date.now()}`, import.meta.url))).json();

export default function register({
  W, test, assert, eq, ADMIN_TOKEN, T0, makeEnv, adminRequest, cookieRequest, call, expectError, setCookieOf,
}) {
  const WEEK_MS = W.SESSION_MAX_AGE_S * 1000;
  const signIn = (env, clock, token = ADMIN_TOKEN, opts = {}) =>
    call(cookieRequest('/api/admin/session', Object.assign({ method: 'POST', json: { token } }, opts)), env, { clock });
  const cookieOf = (r) => /^brew_admin=([^;]*);/.exec(setCookieOf(r.res))[1];
  async function signedIn(env, clock, opts) {
    const r = await signIn(env, clock, ADMIN_TOKEN, opts);
    eq(r.status, 200, JSON.stringify(r.body));
    return cookieOf(r);
  }

  test('session: the shared vector, and values that sign the expiry with the token', async () => {
    const v = CASES.session;
    eq(await W.sessionValue(v.token, v.expiryMs), v.value);
    assert(await W.isValidSession(v.value, v.token, v.expiryMs - 1), 'valid until it expires');
    assert(!(await W.isValidSession(v.value, v.token, v.expiryMs)), 'not at its expiry');
    assert(!(await W.isValidSession(v.value, v.token + 'x', v.expiryMs - 1)), 'another token');
  });

  test('session: sign-in sets a signed, HttpOnly, Secure, SameSite=Strict cookie for /api/admin, 7 days', async () => {
    const { env, clock } = makeEnv();
    const r = await signIn(env, clock);
    eq(r.status, 200);
    eq(r.body, { signedIn: true, publishing: false, publishTarget: null });
    const value = await W.sessionValue(ADMIN_TOKEN, T0 + WEEK_MS);
    eq(setCookieOf(r.res), `brew_admin=${value}; Path=/api/admin; Max-Age=604800; HttpOnly; Secure; SameSite=Strict`);
    assert(!JSON.stringify(r.body).includes(ADMIN_TOKEN) && !setCookieOf(r.res).includes(ADMIN_TOKEN), 'no token');
    eq(r.res.headers.get('Cache-Control'), 'no-store');
    eq(env.SUBMISSIONS.calls.length, 0, 'no storage');
  });

  test('session: Secure is left off only for plain-http localhost', async () => {
    const { env, clock } = makeEnv();
    for (const [base, secure] of [['http://localhost:8000', false], ['http://127.0.0.1:8000', false], ['http://[::1]:8000', false],
      ['http://example.test', true], ['https://localhost', true]]) {
      const req = cookieRequest('/api/admin/session', { method: 'POST', json: { token: ADMIN_TOKEN }, origin: base });
      req.url = base + '/api/admin/session';
      const r = await call(req, env, { clock });
      eq(r.status, 200, base);
      eq(setCookieOf(r.res).includes('; Secure;'), secure, base);
    }
  });

  test('session: a wrong token is 401 with one fixed message that never echoes it, and no cookie', async () => {
    const { env, clock } = makeEnv();
    for (const token of ['wrong-token-wrong-token', '', ADMIN_TOKEN + 'x', ADMIN_TOKEN.slice(0, -1), 12345, null]) {
      const r = await signIn(env, clock, token);
      expectError(r, 401, 'unauthorized', null);
      eq(r.body.error.message, 'That is not the admin token.');
      assert(setCookieOf(r.res) === null, 'no cookie');
      if (typeof token === 'string' && token) assert(!JSON.stringify(r.body).includes(token), 'not echoed');
    }
    expectError(await call(cookieRequest('/api/admin/session', { method: 'POST', json: { token: ADMIN_TOKEN, user: 'x' } }), env, { clock }), 400, 'invalid_field', 'user');
    expectError(await call(cookieRequest('/api/admin/session', { method: 'POST', json: 'x'.repeat(2000) }), env, { clock }), 413, 'too_large');
  });

  test('session: signing in and out needs the page\'s own Origin', async () => {
    const { env, clock } = makeEnv();
    for (const origin of [null, 'https://evil.example', 'https://hub.example.evil.example', 'null', 'http://hub.example']) {
      const r = await signIn(env, clock, ADMIN_TOKEN, { origin });
      expectError(r, 403, 'bad_origin', null);
      assert(setCookieOf(r.res) === null);
      expectError(await call(cookieRequest('/api/admin/session', { method: 'DELETE', origin }), env, { clock }), 403, 'bad_origin');
    }
  });

  test('session: GET says signed in (and where publishing goes, if set up) or 401; DELETE clears the cookie', async () => {
    const { env, clock } = makeEnv();
    expectError(await call(cookieRequest('/api/admin/session'), env, { clock }), 401, 'unauthorized');
    const cookie = await signedIn(env, clock);
    let r = await call(cookieRequest('/api/admin/session', { cookie, origin: null }), env, { clock });
    eq([r.status, r.body], [200, { signedIn: true, publishing: false, publishTarget: null }]);
    env.GITHUB_TOKEN = 'ghp_test';
    env.GITHUB_REPO = 'owner/repo';
    r = await call(adminRequest('/api/admin/session'), env, { clock });
    eq([r.status, r.body], [200, { signedIn: true, publishing: true, publishTarget: 'github' }], 'the Bearer token works too');
    r = await call(cookieRequest('/api/admin/session', { method: 'DELETE', cookie }), env, { clock });
    eq([r.status, r.body], [200, { signedIn: false }]);
    eq(setCookieOf(r.res), 'brew_admin=; Path=/api/admin; Max-Age=0; HttpOnly; Secure; SameSite=Strict');
  });

  test('session: methods, sub-paths and a disabled admin', async () => {
    const { env, clock } = makeEnv();
    const r = await call(cookieRequest('/api/admin/session', { method: 'PUT' }), env, { clock });
    expectError(r, 405, 'method_not_allowed');
    eq(r.res.headers.get('Allow'), 'GET, POST, DELETE');
    expectError(await call(cookieRequest('/api/admin/session/x'), env, { clock }), 404, 'not_found');
    env.ADMIN_TOKEN = 'short';
    expectError(await signIn(env, clock, 'short'), 503, 'admin_disabled');
  });

  test('cookie: opens every admin route; reading needs no Origin', async () => {
    const { env, clock } = makeEnv();
    const cookie = await signedIn(env, clock);
    for (const path of ['/api/admin/submissions', '/api/admin/bans', '/api/admin/reports']) {
      eq((await call(cookieRequest(path, { cookie, origin: null }), env, { clock })).status, 200, path);
    }
    let r = await call(cookieRequest('/api/admin/bans', { method: 'POST', cookie, json: { sha256: 'a'.repeat(64) } }), env, { clock });
    eq([r.status, r.body], [200, { banned: true }]);
    r = await call(cookieRequest(`/api/admin/bans/${'a'.repeat(64)}`, { method: 'DELETE', cookie }), env, { clock });
    eq([r.status, r.body], [200, { deleted: true }]);
  });

  test('cookie: a change carried by the cookie alone needs the page\'s own Origin (403 before any storage)', async () => {
    const { env, clock } = makeEnv();
    const cookie = await signedIn(env, clock);
    env.SUBMISSIONS.calls.length = 0;
    for (const origin of [null, 'https://evil.example', 'null']) {
      expectError(await call(cookieRequest('/api/admin/bans', { method: 'POST', cookie, origin, json: { sha256: 'b'.repeat(64) } }), env, { clock }), 403, 'bad_origin');
      expectError(await call(cookieRequest('/api/admin/submissions/abcdef-12345678', { method: 'DELETE', cookie, origin }), env, { clock }), 403, 'bad_origin');
      expectError(await call(cookieRequest('/api/admin/submissions/abcdef-12345678/publish', { method: 'POST', cookie, origin, json: {} }), env, { clock }), 403, 'bad_origin');
      expectError(await call(cookieRequest('/api/admin/reports/abcdef-12345678', { method: 'DELETE', cookie, origin }), env, { clock }), 403, 'bad_origin');
    }
    eq(env.SUBMISSIONS.calls.length, 0, 'no storage touched');
    const r = await call(adminRequest('/api/admin/bans', { method: 'POST', json: { sha256: 'b'.repeat(64) } }), env, { clock });
    eq(r.status, 200, 'the Bearer token needs no Origin, as review.py sends none');
  });

  test('cookie: expired, tampered, future, foreign and malformed values are 401', async () => {
    const { env, clock } = makeEnv();
    const cookie = await signedIn(env, clock);
    const [expiry, sig] = cookie.split('.');
    const bad = [
      '', 'x', `${expiry}.${sig.slice(0, -1)}`, `${expiry}.${sig.toUpperCase()}`, `${Number(expiry) + 1000}.${sig}`,
      `${expiry}.${'0'.repeat(64)}`, `${cookie}x`, `.${sig}`,
      await W.sessionValue('another-token-0123456789', Number(expiry)),
      await W.sessionValue(ADMIN_TOKEN, T0 + WEEK_MS + 60000), // further ahead than a session lasts
      await W.sessionValue(ADMIN_TOKEN, T0), // expires now
    ];
    for (const value of bad) {
      expectError(await call(cookieRequest('/api/admin/submissions', { cookie: value, origin: null }), env, { clock }), 401, 'unauthorized');
    }
    clock.t = T0 + WEEK_MS - 1;
    eq((await call(cookieRequest('/api/admin/submissions', { cookie, origin: null }), env, { clock })).status, 200, 'last moment');
    clock.t = T0 + WEEK_MS;
    expectError(await call(cookieRequest('/api/admin/submissions', { cookie, origin: null }), env, { clock }), 401, 'unauthorized');
  });

  test('cookie: rotating ADMIN_TOKEN signs every session out', async () => {
    const { env, clock } = makeEnv();
    const cookie = await signedIn(env, clock);
    env.ADMIN_TOKEN = 'a-brand-new-admin-token-0001';
    expectError(await call(cookieRequest('/api/admin/submissions', { cookie, origin: null }), env, { clock }), 401, 'unauthorized');
  });

  test('cookie: a wrong Bearer header is not rescued by a good cookie; other cookies are ignored', async () => {
    const { env, clock } = makeEnv();
    const cookie = await signedIn(env, clock);
    const req = cookieRequest('/api/admin/submissions', { cookie, origin: null });
    req.headers.set('Authorization', 'Bearer wrong-token-wrong-token');
    expectError(await call(req, env, { clock }), 401, 'unauthorized');
    const many = cookieRequest('/api/admin/submissions', { origin: null });
    many.headers.set('Cookie', `other=1; brew_admin_x=nope; brew_admin=${cookie}; last=2`);
    eq((await call(many, env, { clock })).status, 200);
  });

  test('ADMIN_HOST: sign-in and the cookie work only on that host; the Bearer token works anywhere', async () => {
    const { env, clock } = makeEnv();
    env.ADMIN_HOST = 'admin.example.test';
    expectError(await signIn(env, clock), 404, 'not_found');
    expectError(await call(adminRequest('/api/admin/session'), env, { clock }), 404, 'not_found');
    const cookie = await signedIn(env, clock, { host: 'admin.example.test' });
    eq((await call(cookieRequest('/api/admin/submissions', { cookie, origin: null, host: 'admin.example.test' }), env, { clock })).status, 200);
    expectError(await call(cookieRequest('/api/admin/submissions', { cookie, origin: null }), env, { clock }), 401, 'unauthorized', null);
    eq((await call(adminRequest('/api/admin/submissions'), env, { clock })).status, 200, 'review.py keeps working on any host');
  });
}
