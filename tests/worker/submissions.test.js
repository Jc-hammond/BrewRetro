// POST /api/submissions: every check in order, storage layout, rate limit, Discord.

export default function register({
  W, test, assert, eq, DAY_MS, T0, makeCatalog, makeEnv, makeRom, makePng, goodMeta, ORIGIN,
  submitRequest, rawPost, call, expectError, submitOk, withQuietConsole, adminRequest,
}) {
  test('happy path: 201, four keys, record shape, metadata, rate-limit key', async () => {
    const { env, clock } = makeEnv();
    const rom = makeRom({ title: 'HAPPY', size: 65536 });
    const cover = makePng({ padTo: 500 });
    const r = await submitOk(env, clock, { rom, cover });
    eq(Object.keys(r.body), ['id']);
    const id = r.body.id;
    const kv = env.SUBMISSIONS;
    const sha = await W.sha256Hex(rom);

    eq(new Uint8Array(await kv.get(`rom:${id}`, { type: 'arrayBuffer' })).length, 65536);
    eq(new Uint8Array(await kv.get(`cover:${id}`, { type: 'arrayBuffer' })).length, 500);
    eq(await kv.get(`sha:${sha}`), id);
    const { value, metadata } = await kv.getWithMetadata(`sub:${id}`, 'json');
    eq(metadata, { title: 'Test Game', creatorName: 'Tester', receivedAt: '2026-11-13T22:10:00.000Z', sizeBytes: 65536, sha256: sha, flags: 0 });
    eq(value, {
      id, receivedAt: '2026-11-13T22:10:00.000Z', title: 'Test Game', description: 'A test game.\nSecond line.',
      creator: { name: 'Tester', url: 'https://example.com/me' }, tags: ['arcade', 'shooter'],
      sourceUrl: 'https://example.com/src', license: 'MIT', concept: 'Shoot things.', verifiedOnChromatic: false,
      contactEmail: 'tester@example.com',
      rom: { sizeBytes: 65536, sha256: sha, cgb: 'only', headerTitle: 'HAPPY' }, cover: { sizeBytes: 500 },
    });

    const rl = kv.keysWith('rl:');
    eq(rl.length, 1);
    assert(/^rl:2026-11-13:[0-9a-f]{64}$/.test(rl[0]), rl[0]);
    eq(rl[0], `rl:2026-11-13:${await W.sha256Hex('203.0.113.7' + '2026-11-13')}`);
    eq(kv.map.get(rl[0]).ttl, 172800, '2-day TTL');
    eq(await kv.get(rl[0]), '1');
    assert(![...kv.map.keys()].some((k) => k.includes('203.0.113.7')), 'raw IP never stored in keys');
    for (const e of kv.map.values()) {
      if (typeof e.value === 'string') assert(!e.value.includes('203.0.113.7'), 'raw IP never stored in values');
    }
    eq(r.res.headers.get('Cache-Control'), 'no-store');
    eq(r.res.headers.get('X-Content-Type-Options'), 'nosniff');
    assert(!r.res.headers.has('Access-Control-Allow-Origin'));
  });

  test('optional fields omitted from the record when empty; creator.url omitted', async () => {
    const { env, clock } = makeEnv();
    const meta = goodMeta({ creatorUrl: '', sourceUrl: '  ', license: null, concept: undefined });
    delete meta.verifiedOnChromatic;
    const r = await submitOk(env, clock, { meta });
    const rec = JSON.parse(await env.SUBMISSIONS.get(`sub:${r.body.id}`));
    eq(rec.creator, { name: 'Tester' });
    for (const k of ['sourceUrl', 'license', 'concept']) assert(!(k in rec), k);
    eq(rec.verifiedOnChromatic, false);
  });

  test('an update of a live game and a how-to-play line: record order, metadata, the live catalog check', async () => {
    const live = makeRom({ seed: 4100 });
    const { env, clock } = makeEnv({ catalog: makeCatalog([await W.sha256Hex(live)]) }); // one game, g0
    const rom = makeRom({ seed: 4101 });
    const r = await submitOk(env, clock, { rom, meta: goodMeta({ updates: 'g0', controls: ' D-pad moves, A fires. ' }) });
    const { value, metadata } = await env.SUBMISSIONS.getWithMetadata(`sub:${r.body.id}`, 'json');
    eq(Object.keys(value).slice(0, 7), ['id', 'receivedAt', 'updates', 'title', 'description', 'controls', 'creator']);
    eq([value.updates, value.controls], ['g0', 'D-pad moves, A fires.']);
    eq(metadata.updates, 'g0', 'the queue marks it');
    const list = await call(adminRequest('/api/admin/submissions'), env, { clock });
    eq(list.body.submissions[0].updates, 'g0');
    // A URL name that is not live is refused on the field; the live ROM itself is still a duplicate.
    expectError(await call(await submitRequest({ rom: makeRom({ seed: 4102 }), meta: goodMeta({ updates: 'g7' }) }), env, { clock }),
      400, 'invalid_field', 'updates');
    expectError(await call(await submitRequest({ rom: live, meta: goodMeta({ updates: 'g0' }) }), env, { clock }), 409, 'duplicate', 'rom');
    // A catalog that cannot be read does not block it (publishing checks again), as the duplicate check.
    env.ASSETS.fail = true;
    await withQuietConsole(async () => {
      await submitOk(env, clock, { rom: makeRom({ seed: 4103 }), meta: goodMeta({ updates: 'g9' }) });
    });
  });

  test('the owner is told when a submission is an update', () => {
    const record = { id: 'abcdef-12345678', title: 'Game', creator: { name: 'Ada' }, updates: 'old-game', rom: { sizeBytes: 32768 } };
    eq(W.discordMessage(record).content, 'New Brew Retro submission: Game by Ada (32 KB, an update of old-game), id abcdef-12345678');
    const mail = W.submissionEmail(record, 'https://admin.example/admin/');
    eq(mail.subject, 'New update: Game by Ada');
    assert(mail.text.includes('A new version of a live game (old-game)'), mail.text);
  });

  test('413 too_large when Content-Length is missing, bad or over 5 MiB (body untouched)', async () => {
    for (const cl of [null, 5242881, 'abc', -1]) {
      const { env, clock } = makeEnv();
      const req = await submitRequest({ contentLength: cl });
      let read = false;
      req.formData = () => { read = true; throw new Error('should not read'); };
      expectError(await call(req, env, { clock }), 413, 'too_large', null);
      assert(!read, 'body not read');
      eq(env.SUBMISSIONS.calls.length, 0, 'no KV');
    }
    const { env, clock } = makeEnv();
    const req = await submitRequest({ contentLength: 5242880 }); // exactly 5 MiB is allowed past the guard
    eq((await call(req, env, { clock })).status, 201);
  });

  test('503 storage_unavailable when SUBMISSIONS is not bound', async () => {
    const { env, clock } = makeEnv();
    delete env.SUBMISSIONS;
    expectError(await call(await submitRequest(), env, { clock }), 503, 'storage_unavailable', null);
  });

  test('honeypot: 201 with a random id, nothing stored, not counted', async () => {
    const { env, clock } = makeEnv();
    const r = await call(await submitRequest({ website: 'http://spam.example' }), env, { clock });
    eq(r.status, 201);
    assert(W.isValidId(r.body.id));
    eq(env.SUBMISSIONS.map.size, 0, 'nothing stored');
    eq(env.SUBMISSIONS.calls.filter((c) => c[0] === 'put').length, 0);
    // Honeypot ignores even an invalid payload.
    const r2 = await call(await submitRequest({ website: 'x', rawMeta: 'not json', omit: ['rom'] }), env, { clock });
    eq(r2.status, 201);
    eq(env.SUBMISSIONS.map.size, 0);
    // Empty/whitespace honeypot is not a bot.
    eq((await call(await submitRequest({ website: '  ' }), env, { clock })).status, 201);
    eq(env.SUBMISSIONS.keysWith('sub:').length, 1);
  });

  test('malformed multipart -> 400 invalid_field, field null', async () => {
    const { env, clock } = makeEnv();
    const r = await call(rawPost('/api/submissions', 'hello', { 'Content-Type': 'text/plain' }), env, { clock });
    expectError(r, 400, 'invalid_field', null);
    const r2 = await call(rawPost('/api/submissions', '--x\r\ngarbage', { 'Content-Type': 'multipart/form-data; boundary=x' }), env, { clock });
    expectError(r2, 400, 'invalid_field', null);
  });

  test('meta part missing / not JSON / not an object / a file -> 400 invalid_field meta', async () => {
    const { env, clock } = makeEnv();
    expectError(await call(await submitRequest({ omit: ['meta'] }), env, { clock }), 400, 'invalid_field', 'meta');
    expectError(await call(await submitRequest({ rawMeta: '{oops' }), env, { clock }), 400, 'invalid_field', 'meta');
    expectError(await call(await submitRequest({ rawMeta: '[1,2]' }), env, { clock }), 400, 'invalid_field', 'meta');
    expectError(await call(await submitRequest({ rawMeta: 'null' }), env, { clock }), 400, 'invalid_field', 'meta');
    expectError(await call(await submitRequest({ rawMeta: '"str"' }), env, { clock }), 400, 'invalid_field', 'meta');
    // meta sent as a file part
    const fd = new FormData();
    fd.append('rom', new Blob([makeRom()]), 'a.gbc');
    fd.append('cover', new Blob([makePng()]), 'c.png');
    fd.append('meta', new Blob([JSON.stringify(goodMeta())]), 'meta.json');
    const enc = new Request(ORIGIN + '/api/submissions', { method: 'POST', body: fd });
    const body = await enc.arrayBuffer();
    const ct = enc.headers.get('Content-Type');
    expectError(await call(rawPost('/api/submissions', body, { 'Content-Type': ct }), env, { clock }), 400, 'invalid_field', 'meta');
    eq(env.SUBMISSIONS.map.size, 0);
  });

  test('every meta field error surfaces through the API with its field', async () => {
    const { env, clock } = makeEnv();
    const cases = [
      [{ updates: 'Not A Slug' }, 'updates'], [{ updates: 'not-in-the-library' }, 'updates'],
      [{ title: '' }, 'title'], [{ description: 'x'.repeat(281) }, 'description'], [{ controls: 'x'.repeat(161) }, 'controls'],
      [{ controls: 'a\nb' }, 'controls'], [{ creatorName: '' }, 'creatorName'],
      [{ creatorUrl: 'nope' }, 'creatorUrl'], [{ tags: ['nope'] }, 'tags'], [{ sourceUrl: 'mailto:a@b.c' }, 'sourceUrl'],
      [{ license: 'x'.repeat(41) }, 'license'], [{ concept: 'x'.repeat(601) }, 'concept'],
      [{ verifiedOnChromatic: 'yes' }, 'verifiedOnChromatic'], [{ contactEmail: 'x' }, 'contactEmail'],
      [{ confirmOriginal: false }, 'confirmOriginal'],
    ];
    for (const [over, field] of cases) {
      expectError(await call(await submitRequest({ meta: goodMeta(over) }), env, { clock }), 400, 'invalid_field', field);
    }
    eq(env.SUBMISSIONS.keysWith('rl:').length, 0, 'failures not counted');
  });

  test('meta is checked before the ROM, ROM before the cover', async () => {
    const { env, clock } = makeEnv();
    expectError(await call(await submitRequest({ meta: goodMeta({ title: '' }), rom: new Uint8Array(5), cover: new Uint8Array(3) }), env, { clock }),
      400, 'invalid_field', 'title');
    expectError(await call(await submitRequest({ rom: new Uint8Array(5), cover: new Uint8Array(3) }), env, { clock }),
      400, 'invalid_rom', 'rom');
  });

  test('ROM failures -> 400 invalid_rom naming the rule', async () => {
    const { env, clock } = makeEnv();
    const cases = [
      [makeRom({ logo: false }), /logo/i],
      [makeRom({ fixChecksum: false }), /checksum/i],
      [makeRom({ cgb: 0x00 }), /CGB|Color/i],
      [makeRom({ size: 65536, sizeCode: 0 }), /0x148|header/i],
      [new Uint8Array(40000), /power-of-two/i],
      [new Uint8Array(16384), /power-of-two/i],
      [new Uint8Array(4194304 + 65536), /power-of-two/i],
    ];
    for (const [rom, re] of cases) {
      const r = await call(await submitRequest({ rom }), env, { clock });
      expectError(r, 400, 'invalid_rom', 'rom');
      assert(re.test(r.body.error.message), r.body.error.message);
    }
    expectError(await call(await submitRequest({ omit: ['rom'] }), env, { clock }), 400, 'invalid_rom', 'rom');
    // rom sent as a text field instead of a file
    const fd = new FormData();
    fd.append('rom', 'not a file');
    fd.append('cover', new Blob([makePng()]), 'c.png');
    fd.append('meta', JSON.stringify(goodMeta()));
    const enc = new Request(ORIGIN + '/api/submissions', { method: 'POST', body: fd });
    const body = await enc.arrayBuffer();
    expectError(await call(rawPost('/api/submissions', body, { 'Content-Type': enc.headers.get('Content-Type') }), env, { clock }),
      400, 'invalid_rom', 'rom');
    eq(env.SUBMISSIONS.map.size, 0);
  });

  test('cover failures -> 400 invalid_cover', async () => {
    const { env, clock } = makeEnv();
    for (const cover of [makePng({ width: 320, height: 288 }), makePng({ signature: false }), makePng({ padTo: 204801 }), new Uint8Array(0)]) {
      expectError(await call(await submitRequest({ cover }), env, { clock }), 400, 'invalid_cover', 'cover');
    }
    expectError(await call(await submitRequest({ omit: ['cover'] }), env, { clock }), 400, 'invalid_cover', 'cover');
    eq(env.SUBMISSIONS.map.size, 0);
  });

  test('duplicate of a catalog game -> 409 duplicate (games.json read via ASSETS)', async () => {
    const rom = makeRom({ seed: 77 });
    const sha = await W.sha256Hex(rom);
    const { env, clock } = makeEnv({ catalog: makeCatalog(['00'.repeat(32), sha.toUpperCase()]) });
    const r = await call(await submitRequest({ rom }), env, { clock });
    expectError(r, 409, 'duplicate', 'rom');
    const assetReq = env.ASSETS.requests[0];
    eq(new URL(assetReq.url).pathname, '/games.json');
    eq(new URL(assetReq.url).origin, ORIGIN);
    eq(env.SUBMISSIONS.map.size, 0);
  });

  test('games.json is not fetched when a cheaper check fails', async () => {
    const { env, clock } = makeEnv();
    await call(await submitRequest({ meta: goodMeta({ title: '' }) }), env, { clock });
    await call(await submitRequest({ rom: makeRom({ logo: false }) }), env, { clock });
    await call(await submitRequest({ cover: makePng({ width: 1 }) }), env, { clock });
    eq(env.ASSETS.requests.length, 0);
  });

  test('duplicate of a pending submission -> 409 duplicate', async () => {
    const { env, clock } = makeEnv();
    const rom = makeRom({ seed: 5 });
    await submitOk(env, clock, { rom });
    expectError(await call(await submitRequest({ rom, ip: '198.51.100.1' }), env, { clock }), 409, 'duplicate', 'rom');
    eq(env.SUBMISSIONS.keysWith('sub:').length, 1);
  });

  test('a stale sha: index with no submission behind it is cleared and the ROM accepted', async () => {
    const { env, clock } = makeEnv();
    const kv = env.SUBMISSIONS;
    const rom = makeRom({ seed: 6 });
    const sha = await W.sha256Hex(rom);
    const staleId = `${(T0 - 60 * 60 * 1000).toString(36)}-0badc0de`; // a store that failed an hour ago
    await kv.put(`sha:${sha}`, staleId);
    await kv.put(`rom:${staleId}`, 'left over');
    await kv.put(`cover:${staleId}`, 'left over');
    const r = await call(await submitRequest({ rom }), env, { clock });
    eq(r.status, 201);
    eq(kv.map.has(`rom:${staleId}`), false, 'left-over rom removed');
    eq(kv.map.has(`cover:${staleId}`), false, 'left-over cover removed');
    eq(kv.keysWith('sub:').length, 1);
    assert((await kv.get(`sha:${sha}`)) !== staleId, 'index now points at the new submission');
  });

  test('a fresh sha: index with no submission yet still counts as a duplicate (KV lag)', async () => {
    const { env, clock } = makeEnv();
    const kv = env.SUBMISSIONS;
    const rom = makeRom({ seed: 7 });
    const sha = await W.sha256Hex(rom);
    const freshId = `${(T0 - 5000).toString(36)}-0badc0de`; // stored seconds ago, sub: not visible yet
    await kv.put(`sha:${sha}`, freshId);
    await kv.put(`rom:${freshId}`, 'in flight');
    expectError(await call(await submitRequest({ rom }), env, { clock }), 409, 'duplicate', 'rom');
    eq(kv.map.has(`rom:${freshId}`), true, 'nothing deleted');
  });

  test('catalog read failure does not block submissions (fails open, logs)', async () => {
    const { env, clock } = makeEnv();
    env.ASSETS.fail = true;
    let r;
    const logged = await withQuietConsole(async () => { r = await call(await submitRequest(), env, { clock }); });
    eq(r.status, 201);
    assert(logged.length >= 1, 'logged');
  });

  test('queue full: 100 pending -> 503 queue_full; 99 pending -> accepted', async () => {
    const { env, clock } = makeEnv({ pageSize: 30 });
    const kv = env.SUBMISSIONS;
    for (let i = 0; i < 99; i++) await kv.put(`sub:${(1000000 + i).toString(36)}-0000000${i % 10}`, '{}', { metadata: {} });
    const ok = await call(await submitRequest({ rom: makeRom({ seed: 1001 }) }), env, { clock });
    eq(ok.status, 201, '100th accepted');
    eq(kv.keysWith('sub:').length, 100);
    const r = await call(await submitRequest({ rom: makeRom({ seed: 1002 }), ip: '198.51.100.9' }), env, { clock });
    expectError(r, 503, 'queue_full', null);
    eq(kv.keysWith('sub:').length, 100);
  });

  test('rate limit: 11th accepted submission of a UTC day -> 429; resets next day', async () => {
    const { env, clock } = makeEnv();
    for (let i = 0; i < 10; i++) await submitOk(env, clock, { rom: makeRom({ seed: 100 + i }) });
    const r = await call(await submitRequest({ rom: makeRom({ seed: 200 }) }), env, { clock });
    expectError(r, 429, 'rate_limited', null);
    eq(r.body.error.message, "You have reached today's limit of 10 submissions. Please try again tomorrow (UTC).");
    // Another client is unaffected.
    await submitOk(env, clock, { rom: makeRom({ seed: 201 }), ip: '198.51.100.20' });
    // Next UTC day (clock moves past midnight).
    clock.t = Date.UTC(2026, 10, 14, 0, 0, 1);
    await submitOk(env, clock, { rom: makeRom({ seed: 202 }) });
  });

  test('rate limit is checked before validation, but only stored submissions count', async () => {
    const { env, clock } = makeEnv();
    for (let i = 0; i < 10; i++) {
      expectError(await call(await submitRequest({ meta: goodMeta({ title: '' }) }), env, { clock }), 400, 'invalid_field', 'title');
    }
    for (let i = 0; i < 3; i++) eq((await call(await submitRequest({ website: 'bot' }), env, { clock })).status, 201);
    for (let i = 0; i < 10; i++) await submitOk(env, clock, { rom: makeRom({ seed: 300 + i }) });
    // Now limited: even an invalid request or a honeypot gets 429 (check comes first).
    expectError(await call(await submitRequest({ meta: goodMeta({ title: '' }) }), env, { clock }), 429, 'rate_limited');
    expectError(await call(await submitRequest({ website: 'bot' }), env, { clock }), 429, 'rate_limited');
  });

  test('admin upload: no daily limit, not counted, token required, other checks hold', async () => {
    const { env, clock } = makeEnv();
    const kv = env.SUBMISSIONS;
    // Twelve from an admin, then the same connection still has its own ten.
    for (let i = 0; i < 12; i++) {
      eq((await call(await submitRequest({ rom: makeRom({ seed: 2000 + i }), admin: true }), env, { clock })).status, 201);
    }
    eq(kv.keysWith('rl:').length, 0, 'admin uploads are not counted');
    for (let i = 0; i < 10; i++) await submitOk(env, clock, { rom: makeRom({ seed: 2100 + i }) });
    expectError(await call(await submitRequest({ rom: makeRom({ seed: 2200 }) }), env, { clock }), 429, 'rate_limited');
    eq((await call(await submitRequest({ rom: makeRom({ seed: 2201 }), admin: true }), env, { clock })).status, 201);
    eq(kv.keysWith('sub:').length, 23);
    // The same request without the token is refused, and stores nothing.
    const anon = await submitRequest({ rom: makeRom({ seed: 2202 }) });
    const noToken = new Request(ORIGIN + '/api/admin/submissions', { method: 'POST', body: await anon.arrayBuffer(), headers: { 'Content-Type': anon.headers.get('Content-Type') } });
    expectError(await call(noToken, env, { clock }), 401, 'unauthorized');
    // Validation and duplicates still apply.
    expectError(await call(await submitRequest({ meta: goodMeta({ title: '' }), admin: true }), env, { clock }), 400, 'invalid_field', 'title');
    expectError(await call(await submitRequest({ rom: makeRom({ seed: 2201 }), admin: true }), env, { clock }), 409, 'duplicate', 'rom');
    eq(kv.keysWith('sub:').length, 23);
  });

  test('rate-limit counter expires after its 2-day TTL', async () => {
    const { env, clock } = makeEnv();
    await submitOk(env, clock, { rom: makeRom({ seed: 400 }) });
    const key = env.SUBMISSIONS.keysWith('rl:')[0];
    clock.t += 2 * DAY_MS;
    eq(await env.SUBMISSIONS.get(key), null);
  });

  test('Discord: notified via ctx.waitUntil with the announcement message, no email', async () => {
    const { env, clock } = makeEnv({ discord: true });
    const calls = [];
    const fetchFn = async (url, init) => { calls.push({ url, init }); return new Response(null, { status: 204 }); };
    let r;
    const logged = await withQuietConsole(async () => {
      r = await call(await submitRequest({ rom: makeRom({ size: 131072, seed: 9 }) }), env, { clock, fetchFn });
      await Promise.all(r.ctx.promises);
    });
    eq(logged.length, 0, 'no errors logged: ' + JSON.stringify(logged.map(String)));
    eq(r.status, 201);
    eq(r.ctx.promises.length, 1, 'waitUntil called once');
    eq(calls.length, 1);
    eq(calls[0].url, env.DISCORD_WEBHOOK_URL);
    eq(calls[0].init.method, 'POST');
    const payload = JSON.parse(calls[0].init.body);
    eq(payload.content, `New Brew Retro submission: Test Game by Tester (128 KB), id ${r.body.id}`);
    assert(!calls[0].init.body.includes('tester@example.com'), 'no email');
  });

  test('Discord: failure (reject or non-2xx) never fails the submission', async () => {
    for (const fetchFn of [async () => { throw new Error('network down'); }, async () => new Response('x', { status: 500 })]) {
      const { env, clock } = makeEnv({ discord: true });
      let r;
      const logged = await withQuietConsole(async () => {
        r = await call(await submitRequest(), env, { clock, fetchFn });
        await Promise.all(r.ctx.promises);
      });
      eq(r.status, 201);
      eq(env.SUBMISSIONS.keysWith('sub:').length, 1);
      assert(logged.length === 1, 'failure logged');
    }
  });

  test('Discord: not called when DISCORD_WEBHOOK_URL is unset, or for honeypot/failed submissions', async () => {
    const { env, clock } = makeEnv();
    const r = await call(await submitRequest(), env, { clock }); // default fetchFn throws if called
    eq(r.status, 201);
    eq(r.ctx.promises.length, 0);
    const d = makeEnv({ discord: true });
    let n = 0;
    const fetchFn = async () => { n++; return new Response(''); };
    await call(await submitRequest({ website: 'x' }), d.env, { clock: d.clock, fetchFn });
    await call(await submitRequest({ meta: goodMeta({ title: '' }) }), d.env, { clock: d.clock, fetchFn });
    eq(n, 0);
  });

  test('missing CF-Connecting-IP still rate-limits under a shared bucket', async () => {
    const { env, clock } = makeEnv();
    await submitOk(env, clock, { ip: null });
    eq(env.SUBMISSIONS.keysWith('rl:').length, 1);
  });
}
