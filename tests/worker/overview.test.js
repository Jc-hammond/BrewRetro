// GET /api/admin/overview, the admin page's home: counts, today's request estimate and what is
// switched on. tests/test_localapi.py (OverviewTests) checks the local API's answer.

export default function register({
  W, test, assert, eq, ADMIN_TOKEN, EMAIL_ENV, makeEnv, makeCatalog, makeRom, adminRequest, cookieRequest, jsonPost,
  call, expectError, submitOk, withQuietConsole, setCookieOf,
}) {
  const overview = (env, clock) => call(adminRequest('/api/admin/overview'), env, { clock });

  test('overview: an empty deployment', async () => {
    const { env, clock } = makeEnv();
    const r = await overview(env, clock);
    eq(r.status, 200);
    eq(r.res.headers.get('Cache-Control'), 'no-store');
    eq(r.body, {
      pending: 0, oldestPendingAt: null, reports: 0, feedback: 0, bans: 0,
      usage: { day: '2026-11-13', estimate: null, limit: W.DAILY_REQUEST_LIMIT, sampled: false },
      setup: { publishing: false, publishTarget: null, email: false },
    });
  });

  test('overview: counts pending games (oldest first), open reports, feedback and bans, across KV list pages', async () => {
    const { env, clock } = makeEnv({ catalog: makeCatalog(['00'.repeat(32)]), pageSize: 2 });
    const first = await submitOk(env, clock, { rom: makeRom({ seed: 7001 }), ip: '10.9.0.1' });
    const firstAt = JSON.parse(await env.SUBMISSIONS.get(`sub:${first.body.id}`)).receivedAt;
    for (let i = 2; i <= 5; i++) {
      clock.t += 60000;
      await submitOk(env, clock, { rom: makeRom({ seed: 7000 + i }), ip: `10.9.0.${i}` });
    }
    for (let i = 0; i < 3; i++) {
      const r = await call(jsonPost('/api/reports', { slug: 'g0', reason: 'broken', website: '' }, { ip: `10.8.0.${i}` }), env, { clock });
      eq(r.status, 201);
    }
    for (let i = 0; i < 3; i++) {
      const r = await call(jsonPost('/api/feedback', { details: 'More colours, please.', website: '' }, { ip: `10.7.0.${i}` }), env, { clock });
      eq(r.status, 201);
    }
    const ban = await call(adminRequest('/api/admin/bans', { method: 'POST', json: { sha256: 'ab'.repeat(32) } }), env, { clock });
    eq(ban.status, 200);
    const r = await overview(env, clock);
    eq([r.body.pending, r.body.oldestPendingAt, r.body.reports, r.body.feedback, r.body.bans], [5, firstAt, 3, 3, 1]);
  });

  test('overview: usage reads today\'s sampled estimate when DB is bound (0 before the first sample)', async () => {
    const { env, clock } = makeEnv({ db: true });
    let r = await overview(env, clock);
    eq(r.body.usage, { day: '2026-11-13', estimate: 0, limit: W.DAILY_REQUEST_LIMIT, sampled: true });
    env.DB.usageRow('2026-11-13').requests = 4260;
    env.DB.usageRow('2026-11-12').requests = 99999;
    r = await overview(env, clock);
    eq(r.body.usage.estimate, 4260, 'today (UTC) only');
    clock.t += 2 * 60 * 60 * 1000; // past midnight UTC
    r = await overview(env, clock);
    eq([r.body.usage.day, r.body.usage.estimate], ['2026-11-14', 0]);
  });

  test('overview: a D1 failure leaves the estimate null and is logged; the rest still answers', async () => {
    const { env, clock } = makeEnv({ db: true });
    env.DB.failWith = new Error('D1_ERROR: down');
    let r;
    const logged = await withQuietConsole(async () => { r = await overview(env, clock); });
    eq(r.status, 200);
    eq([r.body.usage.sampled, r.body.usage.estimate, r.body.pending], [true, null, 0]);
    assert(logged.some((a) => String(a[0]).includes('usage read failed')));
  });

  test('overview: setup says what is on, never a secret value', async () => {
    const { env, clock } = makeEnv({ email: true });
    env.GITHUB_TOKEN = 'ghp_overview_secret_0123456789';
    env.GITHUB_REPO = 'owner/repo';
    const r = await overview(env, clock);
    eq(r.body.setup, { publishing: true, publishTarget: 'github', email: true });
    const text = JSON.stringify(r.body);
    for (const secret of [env.GITHUB_TOKEN, ADMIN_TOKEN, EMAIL_ENV.EMAIL_API_TOKEN, EMAIL_ENV.ALERT_EMAIL_TO]) {
      assert(!text.includes(secret), 'no secret: ' + secret);
    }
    env.EMAIL_API_URL = 'http://not-https.example';
    eq((await overview(env, clock)).body.setup.email, false, 'email needs all four settings and https');
  });

  test('overview: admin only (token or cookie), GET only, no sub-paths', async () => {
    const { env, clock } = makeEnv();
    expectError(await call(adminRequest('/api/admin/overview', { token: null }), env, { clock }), 401, 'unauthorized', null);
    expectError(await call(adminRequest('/api/admin/overview', { token: 'wrong-token-wrong-token' }), env, { clock }), 401, 'unauthorized');
    const r = await call(adminRequest('/api/admin/overview', { method: 'POST', json: {} }), env, { clock });
    expectError(r, 405, 'method_not_allowed');
    eq(r.res.headers.get('Allow'), 'GET');
    expectError(await call(adminRequest('/api/admin/overview/x'), env, { clock }), 404, 'not_found');
    const signIn = await call(cookieRequest('/api/admin/session', { method: 'POST', json: { token: ADMIN_TOKEN } }), env, { clock });
    const cookie = /^brew_admin=([^;]*);/.exec(setCookieOf(signIn.res))[1];
    eq((await call(cookieRequest('/api/admin/overview', { cookie, origin: null }), env, { clock })).status, 200, 'the page\'s cookie');
    env.ADMIN_TOKEN = 'short';
    expectError(await overview(env, clock), 503, 'admin_disabled');
  });
}
