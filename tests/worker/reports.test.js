// POST /api/reports and the /api/admin/reports routes.

const CASES = await (await fetch(new URL(`../moderation-cases.json?v=${Date.now()}`, import.meta.url))).json();

export default function register({
  W, test, assert, eq, DAY_MS, makeCatalog, makeEnv, adminRequest, jsonPost, call, expectError,
  withQuietConsole,
}) {
  const env1 = () => makeEnv({ catalog: makeCatalog(['00'.repeat(32), '11'.repeat(32)]) }); // slugs g0, g1
  const good = (over = {}) => Object.assign({ slug: 'g0', reason: 'offensive', details: 'The title is a slur.', website: '' }, over);
  const report = (env, clock, body = good(), opts = {}, callOpts = {}) =>
    call(jsonPost('/api/reports', body, opts), env, Object.assign({ clock }, callOpts));

  test('reports: happy path -> 201 { id }, rep:<id> record and metadata, hashed daily counter', async () => {
    const { env, clock } = env1();
    const r = await report(env, clock, good({ contactEmail: '  me@example.com ', details: '  Line one\nline two.  ' }));
    eq(r.status, 201);
    eq(Object.keys(r.body), ['id']);
    assert(W.isValidId(r.body.id));
    const { value, metadata } = await env.SUBMISSIONS.getWithMetadata(`rep:${r.body.id}`, 'json');
    eq(value, { id: r.body.id, receivedAt: '2026-11-13T22:10:00.000Z', slug: 'g0', reason: 'offensive', details: 'Line one\nline two.', contactEmail: 'me@example.com' });
    eq(metadata, { slug: 'g0', reason: 'offensive', receivedAt: '2026-11-13T22:10:00.000Z' });
    const keys = env.SUBMISSIONS.keysWith('rlr:');
    eq(keys, [`rlr:2026-11-13:${await W.sha256Hex('203.0.113.7' + '2026-11-13')}`]);
    eq(env.SUBMISSIONS.map.get(keys[0]).ttl, 172800);
    eq(env.SUBMISSIONS.keysWith('rl:').length, 0, 'separate from the submission counter');
    assert(![...env.SUBMISSIONS.map.keys()].some((k) => k.includes('203.0.113.7')), 'raw IP never stored');
    eq(r.res.headers.get('Cache-Control'), 'no-store');
  });

  test('reports: details optional for "broken", otherwise 10-500 characters; email optional', async () => {
    const { env, clock } = env1();
    eq((await report(env, clock, { slug: 'g1', reason: 'broken' })).status, 201);
    const rec = JSON.parse(await env.SUBMISSIONS.get(env.SUBMISSIONS.keysWith('rep:')[0]));
    eq(rec.details, '');
    assert(!('contactEmail' in rec), 'no email key when none given');
    for (const reason of ['not_original', 'offensive', 'other']) {
      for (const details of [undefined, null, '', '   ', 'x'.repeat(9)]) {
        const body = good({ reason });
        if (details === undefined) delete body.details; else body.details = details;
        const r = await report(env, clock, body, { ip: '198.51.100.1' });
        expectError(r, 400, 'invalid_field', 'details');
        eq(r.body.error.message, 'Please describe the problem in at least 10 characters.');
      }
    }
    eq((await report(env, clock, good({ details: 'x'.repeat(10) }), { ip: '198.51.100.2' })).status, 201);
    eq((await report(env, clock, good({ details: 'x'.repeat(500) }), { ip: '198.51.100.2' })).status, 201);
    expectError(await report(env, clock, good({ details: 'x'.repeat(501) }), { ip: '198.51.100.3' }), 400, 'invalid_field', 'details');
    expectError(await report(env, clock, good({ details: 5 }), { ip: '198.51.100.3' }), 400, 'invalid_field', 'details');
    expectError(await report(env, clock, good({ details: 'tab\there is bad' }), { ip: '198.51.100.3' }), 400, 'invalid_field', 'details');
  });

  test('reports: rule 1a applies to details, the word lists do not', async () => {
    const { env, clock } = env1();
    const r = await report(env, clock, good({ details: `hidden${String.fromCodePoint(0x200B)}text here` }));
    expectError(r, 400, 'invalid_field', 'details');
    eq(r.body.error.message, 'Details contains invisible or unusual characters. Please retype it.');
    const quoted = await report(env, clock, good({ details: 'The title says GRAPE and kiwi bird.' }), {}, { wordLists: CASES.lists });
    eq(quoted.status, 201, 'a report may quote what it is about');
  });

  test('reports: contactEmail shape and limit', async () => {
    const { env, clock } = env1();
    for (const contactEmail of ['nope', 'a@b', 'a b@c.d', 'a@' + 'b'.repeat(116) + '.io', 7]) {
      expectError(await report(env, clock, good({ contactEmail })), 400, 'invalid_field', 'contactEmail');
    }
    eq((await report(env, clock, good({ contactEmail: '' }))).status, 201, 'empty means none');
  });

  test('reports: slug and reason', async () => {
    const { env, clock } = env1();
    const noSlug = good();
    delete noSlug.slug;
    expectError(await report(env, clock, noSlug), 400, 'invalid_field', 'slug');
    expectError(await report(env, clock, good({ slug: 5 })), 400, 'invalid_field', 'slug');
    expectError(await report(env, clock, good({ slug: 'Bad Slug' })), 404, 'unknown_game', 'slug');
    expectError(await report(env, clock, good({ slug: 'not-in-catalog' })), 404, 'unknown_game', 'slug');
    for (const reason of [undefined, 'spam', 'BROKEN', 3, null]) {
      const body = good({ reason });
      if (reason === undefined) delete body.reason;
      const r = await report(env, clock, body);
      expectError(r, 400, 'invalid_field', 'reason');
    }
    eq(env.SUBMISSIONS.keysWith('rep:').length, 0);
  });

  test('reports: content type, JSON shape and unknown fields', async () => {
    const { env, clock } = env1();
    expectError(await report(env, clock, good(), { contentType: 'text/plain' }), 400, 'invalid_field', null);
    expectError(await report(env, clock, good(), { contentType: null }), 400, 'invalid_field', null);
    expectError(await report(env, clock, '{nope'), 400, 'invalid_field', null);
    for (const body of ['[]', 'null', '"x"', '3']) expectError(await report(env, clock, body), 400, 'invalid_field', null);
    expectError(await report(env, clock, good({ extra: 1 })), 400, 'invalid_field', 'extra');
    eq(env.SUBMISSIONS.map.size, 0);
  });

  test('reports: body cap of 2 KB from Content-Length and from the bytes actually read', async () => {
    const { env, clock } = env1();
    const text = JSON.stringify(good());
    const exact = text + ' '.repeat(2048 - new TextEncoder().encode(text).length);
    eq((await report(env, clock, exact)).status, 201, 'exactly 2048 bytes is fine');
    const over = exact + ' ';
    const declared = jsonPost('/api/reports', over);
    let read = false;
    declared.arrayBuffer = () => { read = true; throw new Error('should not read'); };
    const r = await call(declared, env, { clock });
    expectError(r, 413, 'too_large', null);
    assert(!read, 'body not read when Content-Length is over');
    eq(r.body.error.message, 'The request body is too large. The limit is 2 KB.');
    expectError(await report(env, clock, over, { contentLength: 10 }), 413, 'too_large', null);
    expectError(await report(env, clock, over, { contentLength: null }), 413, 'too_large', null);
    expectError(await report(env, clock, good(), { contentLength: 'abc' }), 413, 'too_large', null);
  });

  test('reports: honeypot -> 201 with a random id, nothing stored or counted, no Discord', async () => {
    const { env, clock } = env1();
    env.DISCORD_WEBHOOK_URL = 'https://discord.example/api/webhooks/1/abc';
    for (const website of ['http://spam.example', 5, true]) {
      const r = await report(env, clock, good({ website, slug: 'nope', reason: 'x' })); // even invalid fields
      eq(r.status, 201);
      assert(W.isValidId(r.body.id));
      eq(r.ctx.promises.length, 0, 'no Discord');
    }
    eq(env.SUBMISSIONS.map.size, 0);
    const d = await report(env, clock, good({ website: '   ' }), {}, { fetchFn: async () => new Response(null, { status: 204 }) });
    eq(d.status, 201, 'whitespace is not a bot');
    eq(env.SUBMISSIONS.keysWith('rep:').length, 1);
  });

  test('reports: 5 stored per client per UTC day, then 429; failures and honeypots not counted', async () => {
    const { env, clock } = env1();
    for (let i = 0; i < 3; i++) expectError(await report(env, clock, good({ reason: 'nope' })), 400, 'invalid_field', 'reason');
    for (let i = 0; i < 3; i++) eq((await report(env, clock, good({ website: 'bot' }))).status, 201);
    for (let i = 0; i < 5; i++) eq((await report(env, clock)).status, 201);
    const r = await report(env, clock);
    expectError(r, 429, 'rate_limited', null);
    eq(r.body.error.message, "You have reached today's limit of 5 reports. Please try again tomorrow (UTC).");
    eq((await report(env, clock, good(), { ip: '198.51.100.9' })).status, 201, 'another client');
    clock.t = Date.UTC(2026, 10, 14, 0, 0, 1);
    eq((await report(env, clock)).status, 201, 'next UTC day');
    clock.t += 2 * DAY_MS;
    eq(await env.SUBMISSIONS.get(`rlr:2026-11-13:${await W.sha256Hex('203.0.113.7' + '2026-11-13')}`), null, '2-day TTL');
  });

  test('reports: 200 open reports -> 503 queue_full; storage unbound -> 503 storage_unavailable', async () => {
    const { env, clock } = env1();
    for (let i = 0; i < 199; i++) await env.SUBMISSIONS.put(`rep:${(1000000 + i).toString(36)}-0000000${i % 10}`, '{}', { metadata: {} });
    eq((await report(env, clock)).status, 201, '200th accepted');
    const r = await report(env, clock, good(), { ip: '198.51.100.4' });
    expectError(r, 503, 'queue_full', null);
    eq(env.SUBMISSIONS.keysWith('rep:').length, 200);
    const off = env1();
    delete off.env.SUBMISSIONS;
    expectError(await report(off.env, off.clock), 503, 'storage_unavailable', null);
  });

  test('reports: Discord gets "<slug> (<reason>), id <id>" via waitUntil, never the details or email', async () => {
    const { env, clock } = env1();
    env.DISCORD_WEBHOOK_URL = 'https://discord.example/api/webhooks/1/abc';
    const calls = [];
    const fetchFn = async (url, init) => { calls.push({ url, init }); return new Response(null, { status: 204 }); };
    const r = await report(env, clock, good({ contactEmail: 'me@example.com', details: '@everyone secret details' }), {}, { fetchFn });
    await Promise.all(r.ctx.promises);
    eq(calls.length, 1);
    eq(calls[0].url, env.DISCORD_WEBHOOK_URL);
    const payload = JSON.parse(calls[0].init.body);
    eq(payload, { content: `New Chromatic Hub report: g0 (offensive), id ${r.body.id}`, allowed_mentions: { parse: [] } });
    assert(!calls[0].init.body.includes('me@example.com') && !calls[0].init.body.includes('secret'), 'no email, no details');
    const failing = env1();
    failing.env.DISCORD_WEBHOOK_URL = env.DISCORD_WEBHOOK_URL;
    let f;
    const logged = await withQuietConsole(async () => {
      f = await report(failing.env, failing.clock, good(), {}, { fetchFn: async () => { throw new Error('down'); } });
      await Promise.all(f.ctx.promises);
    });
    eq(f.status, 201, 'a Discord failure never fails the report');
    eq(logged.length, 1);
  });

  test('reports: wrong method -> 405 Allow POST', async () => {
    const { env } = env1();
    const r = await call(adminRequest('/api/reports', { token: null }), env);
    expectError(r, 405, 'method_not_allowed');
    eq(r.res.headers.get('Allow'), 'POST');
  });

  // ---- /api/admin/reports ----

  async function seed(env, clock, n) {
    const ids = [];
    for (let i = 0; i < n; i++) {
      const r = await report(env, clock, good({ slug: i % 2 ? 'g1' : 'g0', contactEmail: 'me@example.com' }), { ip: `10.0.0.${i}` });
      ids.push(r.body.id);
      clock.t += 1000;
    }
    return ids;
  }

  test('admin reports: list oldest first from metadata only, no email; full record; delete; 404s', async () => {
    const { env, clock } = env1();
    const ids = await seed(env, clock, 3);
    env.SUBMISSIONS.calls.length = 0;
    let r = await call(adminRequest('/api/admin/reports'), env);
    eq(r.status, 200);
    eq(r.body.reports.map((x) => x.id), ids);
    eq(r.body.reports[1], { id: ids[1], slug: 'g1', reason: 'offensive', receivedAt: '2026-11-13T22:10:01.000Z' });
    assert(!JSON.stringify(r.body).includes('me@example.com'), 'no email in the list');
    eq(env.SUBMISSIONS.calls.filter((c) => c[0] === 'get').length, 0, 'metadata only');
    r = await call(adminRequest(`/api/admin/reports/${ids[0]}`), env);
    eq(r.status, 200);
    eq(r.body.contactEmail, 'me@example.com');
    eq(r.body.details, 'The title is a slur.');
    r = await call(adminRequest(`/api/admin/reports/${ids[0]}`, { method: 'DELETE' }), env);
    eq(r.body, { deleted: true });
    eq(await env.SUBMISSIONS.get(`rep:${ids[0]}`), null);
    eq(env.SUBMISSIONS.keysWith('rep:').length, 2);
    expectError(await call(adminRequest(`/api/admin/reports/${ids[0]}`), env), 404, 'not_found');
    expectError(await call(adminRequest(`/api/admin/reports/${ids[0]}`, { method: 'DELETE' }), env), 404, 'not_found');
    eq((await call(adminRequest('/api/admin/reports'), makeEnv().env)).body, { reports: [] });
  });

  test('admin reports: auth, bad ids before KV, methods, extra segments', async () => {
    const { env } = env1();
    const paths = [['GET', '/api/admin/reports'], ['GET', '/api/admin/reports/abcdef-12345678'], ['DELETE', '/api/admin/reports/abcdef-12345678']];
    for (const [method, path] of paths) {
      expectError(await call(adminRequest(path, { method, token: null }), env), 401, 'unauthorized', null);
      expectError(await call(adminRequest(path, { method, auth: 'Basic x' }), env), 401, 'unauthorized', null);
    }
    const off = env1();
    off.env.ADMIN_TOKEN = 'short';
    for (const [method, path] of paths) expectError(await call(adminRequest(path, { method }), off.env), 503, 'admin_disabled', null);
    for (const id of ['ABCDEF-12345678', '..', 'abcdef-1234567z']) {
      expectError(await call(adminRequest(`/api/admin/reports/${id}`), env), 404, 'not_found');
    }
    eq(env.SUBMISSIONS.calls.length, 0, 'no KV access');
    let r = await call(adminRequest('/api/admin/reports', { method: 'DELETE' }), env);
    expectError(r, 405, 'method_not_allowed'); eq(r.res.headers.get('Allow'), 'GET');
    r = await call(adminRequest('/api/admin/reports/abcdef-12345678', { method: 'PUT' }), env);
    expectError(r, 405, 'method_not_allowed'); eq(r.res.headers.get('Allow'), 'GET, DELETE');
    expectError(await call(adminRequest('/api/admin/reports/abcdef-12345678/x'), env), 404, 'not_found');
  });
}
