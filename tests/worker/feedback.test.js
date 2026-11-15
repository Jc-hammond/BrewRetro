// POST /api/feedback (about the site itself) and the /api/admin/feedback routes.
// tests/test_feedback.py runs the same cases against the local API.

const CASES = await (await fetch(new URL(`../moderation-cases.json?v=${Date.now()}`, import.meta.url))).json();

export default function register({
  W, test, assert, eq, DAY_MS, EMAIL_ENV, ORIGIN, makeEnv, adminRequest, jsonPost, call, expectError, withQuietConsole,
}) {
  const UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1';
  const good = (over = {}) => Object.assign({ kinds: ['bug'], details: 'The search box loses focus after one letter.', website: '' }, over);
  const feedback = (env, clock, body = good(), opts = {}, callOpts = {}) =>
    call(jsonPost('/api/feedback', body, opts), env, Object.assign({ clock }, callOpts));
  const stored = async (env, id) => JSON.parse(await env.SUBMISSIONS.get(`fb:${id}`));

  test('feedback: happy path -> 201 { id }, fb:<id> record and metadata, hashed daily counter', async () => {
    const { env, clock } = makeEnv();
    const context = { page: '/game.html?g=star-hopper', userAgent: UA, viewport: '390x844', standalone: true };
    const r = await feedback(env, clock, good({
      kinds: ['other', 'bug', 'bug'], details: '  Line one\nline two.  ', contactEmail: '  me@example.com ', context,
    }));
    eq(r.status, 201);
    eq(Object.keys(r.body), ['id']);
    assert(W.isValidId(r.body.id));
    const { value, metadata } = await env.SUBMISSIONS.getWithMetadata(`fb:${r.body.id}`, 'json');
    eq(value, {
      id: r.body.id, receivedAt: '2026-11-13T22:10:00.000Z', kinds: ['bug', 'other'], details: 'Line one\nline two.',
      contactEmail: 'me@example.com', context,
    }, 'topics once each, in the form\'s order');
    eq(metadata, { kinds: ['bug', 'other'], receivedAt: '2026-11-13T22:10:00.000Z' });
    const keys = env.SUBMISSIONS.keysWith('rlf:');
    eq(keys, [`rlf:2026-11-13:${await W.sha256Hex('203.0.113.7' + '2026-11-13')}`]);
    eq(env.SUBMISSIONS.map.get(keys[0]).ttl, 172800);
    eq(env.SUBMISSIONS.keysWith('rlr:').length + env.SUBMISSIONS.keysWith('rl:').length, 0, 'its own counter');
    assert(![...env.SUBMISSIONS.map.keys()].some((k) => k.includes('203.0.113.7')), 'raw IP never stored');
    eq(r.res.headers.get('Cache-Control'), 'no-store');
  });

  test('feedback: kinds optional; email and context left out when not given', async () => {
    const { env, clock } = makeEnv();
    for (const kinds of [undefined, null, []]) {
      const body = good({ kinds });
      if (kinds === undefined) delete body.kinds;
      const r = await feedback(env, clock, body, { ip: `10.0.0.${String(kinds).length}` });
      eq(r.status, 201);
      eq(await stored(env, r.body.id), { id: r.body.id, receivedAt: '2026-11-13T22:10:00.000Z', kinds: [], details: good().details });
    }
    const all = await feedback(env, clock, good({ kinds: ['game', 'feature', 'other', 'bug'], contactEmail: '' }), { ip: '10.0.1.1' });
    eq((await stored(env, all.body.id)).kinds, ['bug', 'feature', 'game', 'other']);
    assert(!('contactEmail' in (await stored(env, all.body.id))), 'empty email means none');
    for (const kinds of ['bug', ['Bug'], ['spam'], [1], ['bug', 'bug', 'bug', 'bug', 'bug'], { 0: 'bug' }, true]) {
      expectError(await feedback(env, clock, good({ kinds }), { ip: '10.0.1.2' }), 400, 'invalid_field', 'kinds');
    }
  });

  test('feedback: details required, 1-2000 characters, rule 1a but not the word lists', async () => {
    const { env, clock } = makeEnv();
    for (const details of [undefined, null, '', '   \n ', 5]) {
      const body = good({ details });
      if (details === undefined) delete body.details;
      expectError(await feedback(env, clock, body), 400, 'invalid_field', 'details');
    }
    eq((await feedback(env, clock, good({ details: 'x' }))).status, 201);
    eq((await feedback(env, clock, good({ details: 'あ'.repeat(2000) }))).status, 201, '2,000 characters of three-byte text fit');
    expectError(await feedback(env, clock, good({ details: 'x'.repeat(2001) }), { ip: '10.0.2.1' }), 400, 'invalid_field', 'details');
    expectError(await feedback(env, clock, good({ details: 'tab\there is bad' }), { ip: '10.0.2.1' }), 400, 'invalid_field', 'details');
    const hidden = await feedback(env, clock, good({ details: `hidden${String.fromCodePoint(0x200B)}text` }), { ip: '10.0.2.1' });
    expectError(hidden, 400, 'invalid_field', 'details');
    eq(hidden.body.error.message, 'Details contains invisible or unusual characters. Please retype it.');
    const quoted = await feedback(env, clock, good({ details: 'A game here says GRAPE and kiwi bird.' }), { ip: '10.0.2.2' }, { wordLists: CASES.lists });
    eq(quoted.status, 201, 'feedback may quote what it is about');
  });

  test('feedback: contactEmail shape and limit', async () => {
    const { env, clock } = makeEnv();
    for (const contactEmail of ['nope', 'a@b', 'a b@c.d', 'a@' + 'b'.repeat(116) + '.io', 7]) {
      expectError(await feedback(env, clock, good({ contactEmail })), 400, 'invalid_field', 'contactEmail');
    }
  });

  test('feedback: context is only page, userAgent, viewport and standalone, each checked', async () => {
    const { env, clock } = makeEnv();
    let n = 0;
    const ok = async (context, expected) => {
      const r = await feedback(env, clock, good({ context }), { ip: `10.0.3.${n++}` });
      eq(r.status, 201, JSON.stringify(context));
      eq((await stored(env, r.body.id)).context, expected);
    };
    await ok({ page: '/', viewport: '1280x800' }, { page: '/', viewport: '1280x800' });
    await ok({ page: '/index.html?q=star%20hop&tag=arcade', standalone: false }, { page: '/index.html?q=star%20hop&tag=arcade', standalone: false });
    await ok({ userAgent: `  ${UA}  ` }, { userAgent: UA });
    await ok({ page: `/${'a'.repeat(299)}` }, { page: `/${'a'.repeat(299)}` });
    const none = await feedback(env, clock, good({ context: { userAgent: '' } }), { ip: '10.0.3.251' });
    assert(!('context' in (await stored(env, none.body.id))), 'an empty context is left out');
    const bad = [
      [], 'page', 5, { extra: 1 }, { page: 'index.html' }, { page: '/a#b' }, { page: '/a b' }, { page: '/é' }, { page: `/${'a'.repeat(300)}` },
      { page: 5 }, { page: null }, { userAgent: 5 }, { userAgent: 'x'.repeat(401) }, { userAgent: 'a\nb' },
      { userAgent: `a${String.fromCodePoint(0x200B)}b` }, { viewport: '390 x 844' }, { viewport: 390 }, { viewport: '123456x1' },
      { standalone: 'yes' }, { standalone: null },
    ];
    for (const context of bad) {
      expectError(await feedback(env, clock, good({ context }), { ip: '10.0.3.252' }), 400, 'invalid_field', 'context');
    }
  });

  test('feedback: content type, JSON shape and unknown fields', async () => {
    const { env, clock } = makeEnv();
    expectError(await feedback(env, clock, good(), { contentType: 'text/plain' }), 400, 'invalid_field', null);
    expectError(await feedback(env, clock, '{nope'), 400, 'invalid_field', null);
    for (const body of ['[]', 'null', '"x"', '3']) expectError(await feedback(env, clock, body), 400, 'invalid_field', null);
    expectError(await feedback(env, clock, good({ slug: 'g0' })), 400, 'invalid_field', 'slug');
    eq(env.SUBMISSIONS.map.size, 0);
  });

  test('feedback: body cap of 8 KB from Content-Length and from the bytes actually read', async () => {
    const { env, clock } = makeEnv();
    const text = JSON.stringify(good());
    const exact = text + ' '.repeat(8192 - new TextEncoder().encode(text).length);
    eq((await feedback(env, clock, exact)).status, 201, 'exactly 8192 bytes is fine');
    const over = exact + ' ';
    const declared = jsonPost('/api/feedback', over);
    let read = false;
    declared.arrayBuffer = () => { read = true; throw new Error('should not read'); };
    const r = await call(declared, env, { clock });
    expectError(r, 413, 'too_large', null);
    assert(!read, 'body not read when Content-Length is over');
    eq(r.body.error.message, 'The request body is too large. The limit is 8 KB.');
    expectError(await feedback(env, clock, over, { contentLength: null }), 413, 'too_large', null);
  });

  test('feedback: honeypot -> 201 with a random id, nothing stored or counted, no Discord', async () => {
    const { env, clock } = makeEnv();
    env.DISCORD_WEBHOOK_URL = 'https://discord.example/api/webhooks/1/abc';
    for (const website of ['http://spam.example', 5, true]) {
      const r = await feedback(env, clock, good({ website, details: '' })); // even invalid fields
      eq(r.status, 201);
      assert(W.isValidId(r.body.id));
      eq(r.ctx.promises.length, 0, 'no Discord');
    }
    eq(env.SUBMISSIONS.map.size, 0);
    const d = await feedback(env, clock, good({ website: '   ' }), {}, { fetchFn: async () => new Response(null, { status: 204 }) });
    eq(d.status, 201, 'whitespace is not a bot');
    eq(env.SUBMISSIONS.keysWith('fb:').length, 1);
  });

  test('feedback: 5 stored per client per UTC day, then 429; failures and honeypots not counted', async () => {
    const { env, clock } = makeEnv();
    for (let i = 0; i < 3; i++) expectError(await feedback(env, clock, good({ details: '' })), 400, 'invalid_field', 'details');
    for (let i = 0; i < 3; i++) eq((await feedback(env, clock, good({ website: 'bot' }))).status, 201);
    for (let i = 0; i < 5; i++) eq((await feedback(env, clock)).status, 201);
    const r = await feedback(env, clock);
    expectError(r, 429, 'rate_limited', null);
    eq(r.body.error.message, "You have reached today's limit of 5 messages. Please try again tomorrow (UTC).");
    eq((await feedback(env, clock, good(), { ip: '198.51.100.9' })).status, 201, 'another client');
    eq(env.SUBMISSIONS.keysWith('rlr:').length, 0, 'reports keep their own limit');
    clock.t = Date.UTC(2026, 10, 14, 0, 0, 1);
    eq((await feedback(env, clock)).status, 201, 'next UTC day');
    clock.t += 2 * DAY_MS;
    eq(await env.SUBMISSIONS.get(`rlf:2026-11-13:${await W.sha256Hex('203.0.113.7' + '2026-11-13')}`), null, '2-day TTL');
  });

  test('feedback: 100 waiting -> 503 queue_full; storage unbound -> 503 storage_unavailable', async () => {
    const { env, clock } = makeEnv();
    for (let i = 0; i < 99; i++) await env.SUBMISSIONS.put(`fb:${(1000000 + i).toString(36)}-0000000${i % 10}`, '{}', { metadata: {} });
    for (let i = 0; i < 300; i++) await env.SUBMISSIONS.put(`rep:${(2000000 + i).toString(36)}-0000000${i % 10}`, '{}', { metadata: {} });
    eq((await feedback(env, clock)).status, 201, '100th accepted (reports count apart)');
    const r = await feedback(env, clock, good(), { ip: '198.51.100.4' });
    expectError(r, 503, 'queue_full', null);
    eq(r.body.error.message, 'Too much feedback is waiting right now. Please try again in a few days.');
    eq(env.SUBMISSIONS.keysWith('fb:').length, 100);
    const off = makeEnv();
    delete off.env.SUBMISSIONS;
    expectError(await feedback(off.env, off.clock), 503, 'storage_unavailable', null);
  });

  test('feedback: Discord and email name the topics and link to #feedback, never the words or the email', async () => {
    const { env, clock } = makeEnv({ db: true });
    Object.assign(env, EMAIL_ENV, { DISCORD_WEBHOOK_URL: 'https://discord.example/api/webhooks/1/abc' });
    const calls = [];
    const fetchFn = async (url, init) => { calls.push({ url, init }); return new Response(null, { status: 204 }); };
    const r = await feedback(env, clock, good({ kinds: ['feature', 'game'], contactEmail: 'me@example.com', details: '@everyone secret words' }), {}, { fetchFn });
    await Promise.all(r.ctx.promises);
    eq(calls.length, 2);
    const discord = calls.find((c) => c.url === env.DISCORD_WEBHOOK_URL);
    eq(JSON.parse(discord.init.body), { content: `New Brew Retro feedback (Feature request, Game won't run), id ${r.body.id}`, allowed_mentions: { parse: [] } });
    const email = JSON.parse(calls.find((c) => c.url === EMAIL_ENV.EMAIL_API_URL).init.body);
    eq(email.subject, "New feedback: Feature request, Game won't run");
    assert(email.text.includes(`${ORIGIN}/admin/#feedback`), email.text);
    for (const c of calls) assert(!c.init.body.includes('me@example.com') && !c.init.body.includes('secret'), 'no email, no words');
    eq(W.discordFeedbackMessage({ id: 'x', kinds: [] }).content, 'New Brew Retro feedback (no topic picked), id x');
    const failing = makeEnv();
    failing.env.DISCORD_WEBHOOK_URL = env.DISCORD_WEBHOOK_URL;
    let f;
    const logged = await withQuietConsole(async () => {
      f = await feedback(failing.env, failing.clock, good(), {}, { fetchFn: async () => { throw new Error('down'); } });
      await Promise.all(f.ctx.promises);
    });
    eq(f.status, 201, 'a Discord failure never fails the feedback');
    eq(logged.length, 1);
  });

  test('feedback: wrong method -> 405 Allow POST', async () => {
    const { env } = makeEnv();
    const r = await call(adminRequest('/api/feedback', { token: null }), env);
    expectError(r, 405, 'method_not_allowed');
    eq(r.res.headers.get('Allow'), 'POST');
  });

  // ---- /api/admin/feedback ----

  async function seed(env, clock, n) {
    const ids = [];
    for (let i = 0; i < n; i++) {
      const r = await feedback(env, clock, good({ details: `Number ${i}`, contactEmail: 'me@example.com', context: { page: '/' } }), { ip: `10.0.0.${i}` });
      ids.push(r.body.id);
      clock.t += 1000;
    }
    return ids;
  }

  test('admin feedback: the list is every item in full, oldest first; one item; delete; 404s', async () => {
    const { env, clock } = makeEnv({ pageSize: 2 });
    const ids = await seed(env, clock, 3);
    await env.SUBMISSIONS.put('rep:abcdef-12345678', '{}', { metadata: {} });
    let r = await call(adminRequest('/api/admin/feedback'), env);
    eq(r.status, 200);
    eq(Object.keys(r.body), ['feedback']);
    eq(r.body.feedback.map((x) => x.id), ids, 'oldest first, across list pages, no reports');
    eq(r.body.feedback[1], {
      id: ids[1], receivedAt: '2026-11-13T22:10:01.000Z', kinds: ['bug'], details: 'Number 1', contactEmail: 'me@example.com', context: { page: '/' },
    });
    r = await call(adminRequest(`/api/admin/feedback/${ids[0]}`), env);
    eq(r.status, 200);
    eq([r.body.contactEmail, r.body.details], ['me@example.com', 'Number 0']);
    r = await call(adminRequest(`/api/admin/feedback/${ids[0]}`, { method: 'DELETE' }), env);
    eq(r.body, { deleted: true });
    eq(await env.SUBMISSIONS.get(`fb:${ids[0]}`), null);
    eq((await call(adminRequest('/api/admin/feedback'), env)).body.feedback.map((x) => x.id), ids.slice(1));
    expectError(await call(adminRequest(`/api/admin/feedback/${ids[0]}`), env), 404, 'not_found');
    expectError(await call(adminRequest(`/api/admin/feedback/${ids[0]}`, { method: 'DELETE' }), env), 404, 'not_found');
    eq(await env.SUBMISSIONS.get('rep:abcdef-12345678'), '{}', 'reports untouched');
    eq((await call(adminRequest('/api/admin/feedback'), makeEnv().env)).body, { feedback: [] });
  });

  test('admin feedback: an item that cannot be read is left out of the list', async () => {
    const { env, clock } = makeEnv();
    const [id] = await seed(env, clock, 1);
    await env.SUBMISSIONS.put('fb:abcdef-12345678', 'not json', { metadata: {} });
    eq((await call(adminRequest('/api/admin/feedback'), env)).body.feedback.map((x) => x.id), [id]);
  });

  test('admin feedback: auth, bad ids before KV, methods, extra segments', async () => {
    const { env } = makeEnv();
    const paths = [['GET', '/api/admin/feedback'], ['GET', '/api/admin/feedback/abcdef-12345678'], ['DELETE', '/api/admin/feedback/abcdef-12345678']];
    for (const [method, path] of paths) {
      expectError(await call(adminRequest(path, { method, token: null }), env), 401, 'unauthorized', null);
      expectError(await call(adminRequest(path, { method, auth: 'Basic x' }), env), 401, 'unauthorized', null);
    }
    const off = makeEnv();
    off.env.ADMIN_TOKEN = 'short';
    for (const [method, path] of paths) expectError(await call(adminRequest(path, { method }), off.env), 503, 'admin_disabled', null);
    for (const id of ['ABCDEF-12345678', '..', 'abcdef-1234567z']) {
      expectError(await call(adminRequest(`/api/admin/feedback/${id}`), env), 404, 'not_found');
    }
    eq(env.SUBMISSIONS.calls.length, 0, 'no KV access');
    let r = await call(adminRequest('/api/admin/feedback', { method: 'DELETE' }), env);
    expectError(r, 405, 'method_not_allowed'); eq(r.res.headers.get('Allow'), 'GET');
    r = await call(adminRequest('/api/admin/feedback/abcdef-12345678', { method: 'PUT' }), env);
    expectError(r, 405, 'method_not_allowed'); eq(r.res.headers.get('Allow'), 'GET, DELETE');
    expectError(await call(adminRequest('/api/admin/feedback/abcdef-12345678/x'), env), 404, 'not_found');
  });
}
