// The /api/admin/submissions routes: auth, id checks, list, record, files, delete (publish: publish.test.js).

export default function register({
  W, test, assert, eq, ADMIN_TOKEN, makeEnv, makeCtx, makeRom, makePng, goodMeta, submitRequest,
  adminRequest, call, expectError, submitOk,
}) {
  async function seed(env, clock, n) {
    const ids = [];
    for (let i = 0; i < n; i++) {
      const r = await submitOk(env, clock, { rom: makeRom({ seed: 5000 + i }), meta: goodMeta({ title: `Game ${i}` }), ip: `10.0.0.${i}` });
      ids.push(r.body.id);
      clock.t += 1000;
    }
    return ids;
  }

  const ADMIN_PATHS = (id) => [
    ['GET', '/api/admin/submissions'],
    ['GET', `/api/admin/submissions/${id}`],
    ['GET', `/api/admin/submissions/${id}/rom`],
    ['GET', `/api/admin/submissions/${id}/cover`],
    ['DELETE', `/api/admin/submissions/${id}`],
    ['POST', `/api/admin/submissions/${id}/publish`],
  ];

  test('admin: token unset or shorter than 16 chars -> 503 admin_disabled on every route', async () => {
    for (const token of [undefined, '', 'short', 'x'.repeat(15)]) {
      const { env } = makeEnv();
      if (token === undefined) delete env.ADMIN_TOKEN; else env.ADMIN_TOKEN = token;
      for (const [method, path] of ADMIN_PATHS('abcdef-12345678')) {
        expectError(await call(adminRequest(path, { method, token: token || 'whatever-long-enough-token' }), env), 503, 'admin_disabled', null);
      }
      eq(env.SUBMISSIONS.calls.length, 0, 'no KV access');
    }
  });

  test('admin: missing, wrong, malformed token -> 401 unauthorized on every route, no KV access', async () => {
    const { env } = makeEnv();
    const bad = [
      { token: null }, { token: 'wrong-token-wrong-token' }, { token: ADMIN_TOKEN + 'x' }, { token: ADMIN_TOKEN.slice(0, -1) },
      { auth: ADMIN_TOKEN }, { auth: `Basic ${ADMIN_TOKEN}` }, { auth: 'Bearer ' }, { auth: `bearer${ADMIN_TOKEN}` },
    ];
    for (const b of bad) {
      for (const [method, path] of ADMIN_PATHS('abcdef-12345678')) {
        const r = await call(adminRequest(path, Object.assign({ method }, b)), env);
        expectError(r, 401, 'unauthorized', null);
      }
    }
    eq(env.SUBMISSIONS.calls.length, 0, 'no KV access');
  });

  test('admin: bad id pattern -> 404 before any KV access', async () => {
    const { env } = makeEnv();
    for (const id of ['ABCDEF-12345678', 'abc-12345678', 'abcdef-1234567z', '..', 'abcdef-12345678x', '%2e%2e']) {
      for (const [method, path] of ADMIN_PATHS(id).slice(1)) {
        expectError(await call(adminRequest(path, { method }), env), 404, 'not_found', null);
      }
    }
    eq(env.SUBMISSIONS.calls.length, 0, 'no KV access');
  });

  test('admin: 503 storage_unavailable when SUBMISSIONS missing (after auth)', async () => {
    const { env } = makeEnv();
    delete env.SUBMISSIONS;
    expectError(await call(adminRequest('/api/admin/submissions'), env), 503, 'storage_unavailable');
    expectError(await call(adminRequest('/api/admin/submissions', { token: 'nope-nope-nope-nope' }), env), 401, 'unauthorized');
  });

  test('admin: list oldest first, follows the cursor across pages, summary fields only', async () => {
    const { env, clock } = makeEnv({ pageSize: 2 });
    const ids = await seed(env, clock, 5);
    // Add one whose id sorts first but which was received last.
    const kv = env.SUBMISSIONS;
    await kv.put('sub:000000-aaaaaaaa', '{}', { metadata: { title: 'Late', creatorName: 'L', receivedAt: '2027-01-01T00:00:00.000Z', sizeBytes: 32768, sha256: 'f'.repeat(64) } });
    kv.calls.length = 0;
    const r = await call(adminRequest('/api/admin/submissions'), env);
    eq(r.status, 200);
    eq(r.body.submissions.map((s) => s.id), [...ids, '000000-aaaaaaaa']);
    eq(Object.keys(r.body.submissions[0]), ['id', 'title', 'creatorName', 'receivedAt', 'sizeBytes', 'sha256', 'flags', 'updates']);
    eq(r.body.submissions[0].updates, null, 'not an update');
    eq(r.body.submissions[0].flags, 0);
    eq(r.body.submissions[0].title, 'Game 0');
    assert(!JSON.stringify(r.body).includes('tester@example.com'), 'no email in list');
    assert(kv.calls.filter((c) => c[0] === 'list').length >= 3, 'followed cursor');
    eq(kv.calls.filter((c) => c[0] === 'get').length, 0, 'list uses metadata only');
    eq(r.res.headers.get('Cache-Control'), 'no-store');
  });

  test('admin: empty list', async () => {
    const { env } = makeEnv();
    const r = await call(adminRequest('/api/admin/submissions'), env);
    eq(r.status, 200);
    eq(r.body, { submissions: [] });
  });

  test('admin: GET record returns the full stored record', async () => {
    const { env, clock } = makeEnv();
    const [id] = await seed(env, clock, 1);
    const r = await call(adminRequest(`/api/admin/submissions/${id}`), env);
    eq(r.status, 200);
    eq(r.body.id, id);
    eq(r.body.contactEmail, 'tester@example.com');
    eq(r.res.headers.get('Cache-Control'), 'no-store');
    eq(r.res.headers.get('X-Content-Type-Options'), 'nosniff');
    expectError(await call(adminRequest('/api/admin/submissions/abcdef-12345678'), env), 404, 'not_found');
  });

  test('admin: GET rom and cover return the exact bytes with the right headers', async () => {
    const { env, clock } = makeEnv();
    const rom = makeRom({ seed: 4242, size: 65536 });
    const cover = makePng({ padTo: 333 });
    const id = (await submitOk(env, clock, { rom, cover })).body.id;

    let res = await W.handle(adminRequest(`/api/admin/submissions/${id}/rom`), env, makeCtx(), {});
    eq(res.status, 200);
    eq(res.headers.get('Content-Type'), 'application/octet-stream');
    eq(res.headers.get('Content-Disposition'), `attachment; filename="${id}.gbc"`);
    eq(res.headers.get('Cache-Control'), 'no-store');
    eq(res.headers.get('X-Content-Type-Options'), 'nosniff');
    eq(await W.sha256Hex(await res.arrayBuffer()), await W.sha256Hex(rom));

    res = await W.handle(adminRequest(`/api/admin/submissions/${id}/cover`), env, makeCtx(), {});
    eq(res.status, 200);
    eq(res.headers.get('Content-Type'), 'image/png');
    eq(res.headers.get('Cache-Control'), 'no-store');
    eq(new Uint8Array(await res.arrayBuffer()).length, 333);

    expectError(await call(adminRequest('/api/admin/submissions/abcdef-12345678/rom'), env), 404, 'not_found');
    expectError(await call(adminRequest('/api/admin/submissions/abcdef-12345678/cover'), env), 404, 'not_found');
  });

  test('admin: DELETE removes sub:, rom:, cover:, sha: and keeps others; unknown -> 404', async () => {
    const { env, clock } = makeEnv();
    const ids = await seed(env, clock, 2);
    const kv = env.SUBMISSIONS;
    const rec = JSON.parse(await kv.get(`sub:${ids[0]}`));
    const r = await call(adminRequest(`/api/admin/submissions/${ids[0]}`, { method: 'DELETE' }), env);
    eq(r.status, 200);
    eq(r.body, { deleted: true });
    for (const k of [`sub:${ids[0]}`, `rom:${ids[0]}`, `cover:${ids[0]}`, `sha:${rec.rom.sha256}`]) eq(await kv.get(k), null, k);
    assert((await kv.get(`sub:${ids[1]}`)) !== null, 'other submission kept');
    eq(kv.keysWith('sha:').length, 1);
    eq(kv.keysWith('rl:').length, 2, 'rate-limit counters untouched');
    expectError(await call(adminRequest(`/api/admin/submissions/${ids[0]}`, { method: 'DELETE' }), env), 404, 'not_found');
    // The same ROM can be submitted again after deletion.
    const again = await call(await submitRequest({ rom: makeRom({ seed: 5000 }), ip: '10.9.9.9' }), env, { clock });
    eq(again.status, 201);
  });

  test('admin routes and errors never carry CORS headers; JSON content type', async () => {
    const { env } = makeEnv();
    const r = await call(adminRequest('/api/admin/submissions'), env);
    assert(!r.res.headers.has('Access-Control-Allow-Origin'));
    assert(r.res.headers.get('Content-Type').startsWith('application/json'));
  });
}
