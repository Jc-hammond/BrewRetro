// Telling the owner: notifyOwner's Discord and email messages, the daily email cap, and the
// sampled request estimate behind the usage alerts (randomness and the clock are injected).

export default function register({
  W, test, assert, eq, DAY_MS, EMAIL_ENV, makeEnv, makeCatalog, makeCtx, makeRom, submitRequest, jsonPost, goodMeta,
  ORIGIN, call, withQuietConsole,
}) {
  const EMAIL_URL = EMAIL_ENV.EMAIL_API_URL;
  const LIMIT = W.DAILY_REQUEST_LIMIT;

  /** A fetch that records every call and answers 200 (or `status`). */
  function recorder(status = 200) {
    const calls = [];
    const fn = async (url, init) => { calls.push({ url, init, body: JSON.parse(init.body) }); return new Response('{"success":true}', { status }); };
    return { calls, fn, emails: () => calls.filter((c) => c.url === EMAIL_URL) };
  }

  async function settle(r) {
    for (let i = 0; i < 5; i++) await Promise.all(r.ctx.promises); // jobs may add jobs
    return r;
  }

  async function submit(env, clock, fetchFn, opts = {}, callOpts = {}) {
    return settle(await call(await submitRequest(opts), env, Object.assign({ clock, fetchFn }, callOpts)));
  }

  test('notify: email is off unless all four settings are present and the endpoint is https', async () => {
    for (const drop of ['EMAIL_API_TOKEN', 'EMAIL_API_URL', 'ALERT_EMAIL_TO', 'ALERT_EMAIL_FROM', 'http', 'blank', 'junk']) {
      const { env, clock } = makeEnv({ email: true, db: true });
      if (drop === 'http') env.EMAIL_API_URL = 'http://email.example/send';
      else if (drop === 'blank') env.ALERT_EMAIL_TO = '   ';
      else if (drop === 'junk') env.EMAIL_API_URL = 'not a url';
      else delete env[drop];
      const rec = recorder();
      const r = await submit(env, clock, rec.fn, {}, { random: () => 0 });
      eq(r.status, 201, drop);
      eq(rec.calls.length, 0, `${drop}: nothing sent`);
      eq(env.DB.tables.usage.get('2026-11-13'), { requests: W.USAGE_SAMPLE, alerted: 0, emails: 0 },
        `${drop}: only the usage sample is written (the admin page's meter), no email counted`);
    }
  });

  test('notify: a submission emails the owner (title, creator, flags, admin link) and still posts to Discord', async () => {
    const { env, clock } = makeEnv({ email: true, db: true, discord: true });
    env.ADMIN_HOST = 'admin.example.test';
    const rec = recorder();
    const r = await submit(env, clock, rec.fn, { meta: goodMeta({ title: 'Tom & <Jerry> "Run"', description: 'Write to me@example.org' }) });
    eq(r.status, 201);
    eq(rec.calls.map((c) => c.url), ['https://discord.example/api/webhooks/1/abc', EMAIL_URL]);
    const { init, body } = rec.emails()[0];
    eq(init.method, 'POST');
    eq(init.headers, { Authorization: 'Bearer test-email-api-token', 'Content-Type': 'application/json' });
    eq(Object.keys(body), ['from', 'to', 'subject', 'text', 'html']);
    eq([body.from, body.to], ['Brew Retro <alerts@example.com>', 'owner@example.com']);
    eq(body.subject, 'New submission: Tom & <Jerry> "Run" by Tester');
    const link = `https://admin.example.test/admin/#submission/${r.body.id}`;
    for (const part of ['Title: Tom & <Jerry> "Run"', 'Creator: Tester', 'ROM: 32 KB', 'Flags: 1',
      'contact_info in description: Looks like it contains an email address.', `Review it: ${link}`]) {
      assert(body.text.includes(part), 'text has ' + part);
    }
    assert(body.html.includes('Tom &amp; &lt;Jerry&gt; &quot;Run&quot;') && !body.html.includes('<Jerry>'), 'HTML escaped');
    assert(body.html.includes(link), 'HTML link');
    for (const s of [body.text, body.html, body.subject]) assert(!s.includes('tester@example.com'), 'no contact email');
    eq(env.DB.tables.usage.get('2026-11-13').emails, 1, 'counted towards the cap');
  });

  test('notify: without ADMIN_HOST the email links to this deployment\'s admin page', () => {
    const rec = { id: 'abcdef-12345678', title: 'T', creator: { name: 'C' }, rom: { sizeBytes: 65536 } };
    const msg = W.ownerMessages({ type: 'submission', record: rec }, `${ORIGIN}/admin/`);
    assert(msg.email.text.includes(`${ORIGIN}/admin/#submission/abcdef-12345678`));
    assert(msg.email.text.includes('Flags: none'));
    eq(msg.discord, W.discordMessage(rec), 'Discord message unchanged');
  });

  test('notify: a report emails the game, the reason and a link, never the details or the reporter\'s email', async () => {
    const { env, clock } = makeEnv({ email: true, db: true, catalog: makeCatalog(['00'.repeat(32)]) });
    const rec = recorder();
    const r = await settle(await call(jsonPost('/api/reports', { slug: 'g0', reason: 'offensive', details: 'secret words here', contactEmail: 'me@example.com', website: '' }), env, { clock, fetchFn: rec.fn }));
    eq(r.status, 201);
    const { body } = rec.emails()[0];
    eq(body.subject, 'New report: g0 (offensive)');
    assert(body.text.includes('Game: g0') && body.text.includes('Reason: offensive'));
    assert(body.text.includes(`${ORIGIN}/admin/#reports/${r.body.id}`));
    for (const s of [body.text, body.html]) assert(!s.includes('secret words') && !s.includes('me@example.com'), 'private parts left out');
  });

  test('notify: a failed or refused send never fails the request; it is logged', async () => {
    for (const fetchFn of [async () => { throw new Error('email down'); }, async () => new Response('no', { status: 500 })]) {
      const { env, clock } = makeEnv({ email: true, db: true, discord: true });
      let r;
      const logged = await withQuietConsole(async () => { r = await submit(env, clock, fetchFn); });
      eq(r.status, 201);
      assert(logged.length >= 2, 'both failures logged');
      assert(!JSON.stringify(logged).includes(EMAIL_ENV.EMAIL_API_TOKEN), 'the email token is never logged');
    }
  });

  test('notify: no DB binding means no email (the cap lives there); Discord still goes', async () => {
    const { env, clock } = makeEnv({ email: true, discord: true });
    const rec = recorder();
    let r;
    const logged = await withQuietConsole(async () => { r = await submit(env, clock, rec.fn); });
    eq(r.status, 201);
    eq(rec.calls.map((c) => c.url), ['https://discord.example/api/webhooks/1/abc']);
    assert(logged.some((a) => String(a[0]).includes('DB binding')), 'says why');
  });

  test('notify: at most EMAIL_DAILY_CAP submission and report emails per UTC day', async () => {
    const { env, clock } = makeEnv({ email: true, db: true });
    const rec = recorder();
    await submit(env, clock, rec.fn);
    env.DB.usageRow('2026-11-13').emails = W.EMAIL_DAILY_CAP - 1;
    const logged = await withQuietConsole(async () => {
      for (let i = 0; i < 2; i++) await submit(env, clock, rec.fn, { rom: makeRom({ seed: 900 + i }), ip: `10.1.1.${i}` });
    });
    eq(rec.emails().length, 2, 'the first, and the one that reaches the cap; not the next');
    assert(logged.some((a) => String(a[0]).includes('cap of 30')), 'logged');
    clock.t += DAY_MS;
    await submit(env, clock, rec.fn, { rom: makeRom({ seed: 990 }), ip: '10.1.2.1' });
    eq(rec.emails().length, 3, 'a new UTC day, a new cap');
  });

  // ---- usage ----

  const ping = (env, clock, rec, random = () => 0, ctx = makeCtx()) =>
    call(new Request(ORIGIN + '/api/nope'), env, { clock, fetchFn: rec.fn, random, ctx }).then(settle);

  test('usage: one invocation in USAGE_SAMPLE adds USAGE_SAMPLE to today\'s estimate (random < 1/20)', async () => {
    const { env, clock } = makeEnv({ email: true, db: true });
    const rec = recorder();
    await ping(env, clock, rec, () => 0.05); // not below 1/20
    eq(env.DB.tables, null, 'not sampled: no D1 at all');
    await ping(env, clock, rec, () => 0.0499);
    await ping(env, clock, rec, () => 0);
    await ping(env, clock, rec, () => 0.9);
    eq(env.DB.tables.usage.get('2026-11-13').requests, 2 * W.USAGE_SAMPLE);
    clock.t += DAY_MS;
    await ping(env, clock, rec);
    eq(env.DB.tables.usage.get('2026-11-14').requests, W.USAGE_SAMPLE, 'counted per UTC day');
    eq(rec.calls.length, 0, 'far from any threshold');
  });

  test('usage: DB alone runs the meter: sampled and counted, but no email and no threshold marked as alerted', async () => {
    const { env, clock } = makeEnv({ db: true });
    const rec = recorder();
    await ping(env, clock, rec);
    const row = env.DB.tables.usage.get('2026-11-13');
    eq(row.requests, W.USAGE_SAMPLE);
    row.requests = LIMIT;
    await ping(env, clock, rec);
    eq(rec.calls.length, 0, 'nothing sent without email');
    eq(row.alerted, 0, 'not marked: alerts still work if email is set up later today');
    eq(env.DB.count(W.SQL.usageAlert), 0);
    Object.assign(env, EMAIL_ENV);
    await ping(env, clock, rec);
    eq(rec.emails().length, 1, 'email set up: the 100% alert goes out');
    eq(row.alerted, 100);
  });

  test('usage: no DB binding, no sampling (and nothing breaks)', async () => {
    const { env, clock } = makeEnv({ email: true });
    const ctx = makeCtx();
    const r = await ping(env, clock, recorder(), () => 0, ctx);
    eq(r.status, 404);
    eq(ctx.promises.length, 0, 'nothing scheduled');
  });

  test('usage: every kind of invocation is sampled, and counting is done in waitUntil', async () => {
    const { env, clock } = makeEnv({ email: true, db: true });
    const rec = recorder();
    for (const path of ['/api/stats', '/admin/', '/_worker.js', '/index.html']) {
      const ctx = makeCtx();
      await call(new Request(ORIGIN + path), env, { clock, fetchFn: rec.fn, random: () => 0, ctx });
      assert(ctx.promises.length >= 1, 'scheduled: ' + path);
      await Promise.all(ctx.promises);
    }
    eq(env.DB.tables.usage.get('2026-11-13').requests, 4 * W.USAGE_SAMPLE);
  });

  test('usage: emails once at 50%, 80% and 100%, never twice for a threshold, only the highest when jumping', async () => {
    const { env, clock } = makeEnv({ email: true, db: true });
    const rec = recorder();
    await ping(env, clock, rec); // creates the tables and today's row
    const row = env.DB.tables.usage.get('2026-11-13');
    row.requests = LIMIT / 2 - W.USAGE_SAMPLE - 1;
    await ping(env, clock, rec);
    eq(rec.emails().length, 0, 'just under 50%');
    await ping(env, clock, rec);
    eq(rec.emails().length, 1, 'crossed 50%');
    assert(rec.emails()[0].body.subject.includes('50%'));
    await ping(env, clock, rec);
    await ping(env, clock, rec);
    eq(rec.emails().length, 1, 'not again for 50%');
    row.requests = LIMIT;
    await ping(env, clock, rec);
    eq(rec.emails().length, 2, 'one email for jumping past 80% and 100%');
    eq(rec.emails()[1].body.subject, 'Brew Retro has used its free requests for today');
    eq(row.alerted, 100);
    await ping(env, clock, rec);
    eq(rec.emails().length, 2, 'nothing more today');
    clock.t += DAY_MS;
    env.DB.usageRow('2026-11-14').requests = LIMIT * 0.8;
    await ping(env, clock, rec);
    eq(rec.emails().length, 3, 'a new day alerts again');
    assert(rec.emails()[2].body.subject.includes('80%'));
  });

  test('usage: requests crossing a threshold at the same time send one email', async () => {
    const { env, clock } = makeEnv({ email: true, db: true });
    const rec = recorder();
    await ping(env, clock, rec);
    env.DB.tables.usage.get('2026-11-13').requests = LIMIT * 0.8 - 1;
    const runs = [];
    for (let i = 0; i < 5; i++) runs.push(call(new Request(ORIGIN + '/api/stats'), env, { clock, fetchFn: rec.fn, random: () => 0 }));
    await Promise.all((await Promise.all(runs)).map(settle));
    eq(rec.emails().length, 1);
  });

  test('usage: alerts go out even once the day\'s submission emails used up the cap', async () => {
    const { env, clock } = makeEnv({ email: true, db: true });
    const rec = recorder();
    await ping(env, clock, rec);
    const row = env.DB.tables.usage.get('2026-11-13');
    row.emails = W.EMAIL_DAILY_CAP;
    row.requests = LIMIT;
    await ping(env, clock, rec);
    eq(rec.emails().length, 1);
    eq(row.emails, W.EMAIL_DAILY_CAP + 1, 'still counted');
  });

  test('usage: the email says what is happening, what stops, what keeps working, when it resets, how to lift it', () => {
    const at = Date.UTC(2026, 10, 13, 21, 30); // 2.5 hours before midnight UTC
    const half = W.usageEmail(50, 50020, at);
    eq(half.subject, "Brew Retro has used 50% of today's free requests");
    for (const part of ['about 50,020 of the 100,000 requests a day', 'If it reaches 100%',
      'Stops working: play counts, likes, uploads, reports, feedback and the admin page.',
      'Keeps working: every page of the site, and the games themselves still load and play.',
      'It resets at 00:00 UTC, in about 3 hours.', 'Workers Paid plan removes this daily limit']) {
      assert(half.text.includes(part), 'has: ' + part);
    }
    const full = W.usageEmail(100, 100000, Date.UTC(2026, 10, 13, 23, 59));
    assert(full.text.includes('At the limit') && full.text.includes('in about 1 hour.'), full.text);
    assert(full.html.startsWith('<p>') && full.html.includes('<ul><li>'), 'HTML version');
    eq(W.ownerMessages({ type: 'usage', threshold: 80, estimate: 80000, nowMs: at }, '').discord, undefined, 'email only');
  });

  test('usage: crossedThreshold', () => {
    eq(W.crossedThreshold(49999, 0), null);
    eq(W.crossedThreshold(50000, 0), 50);
    eq(W.crossedThreshold(50000, 50), null);
    eq(W.crossedThreshold(85000, 50), 80);
    eq(W.crossedThreshold(120000, 0), 100);
    eq(W.crossedThreshold(120000, 100), null);
  });

  test('usage: a D1 failure while counting is logged and never fails the request', async () => {
    const { env, clock } = makeEnv({ email: true, db: true });
    env.DB.failWith = new Error('D1_ERROR: down');
    let r;
    const logged = await withQuietConsole(async () => { r = await ping(env, clock, recorder()); });
    eq(r.status, 404, 'the answer is unaffected');
    assert(logged.some((a) => String(a[0]).includes('usage count failed')));
  });
}
