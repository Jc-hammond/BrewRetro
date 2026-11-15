// Routing: static pass-through, the hidden worker source, unknown paths, methods, 500s.

export default function register({
  W, test, assert, eq, makeEnv, makeCtx, ORIGIN, submitRequest, adminRequest, call, expectError,
  withQuietConsole,
}) {
  test('non-API requests go to env.ASSETS.fetch untouched', async () => {
    const { env } = makeEnv();
    for (const path of ['/', '/index.html', '/games.json', '/api', '/apix/submissions', '/play/index.html?g=x']) {
      const req = new Request(ORIGIN + path);
      const res = await W.handle(req, env, makeCtx(), {});
      eq(res.status, 200, path);
      assert(env.ASSETS.requests[env.ASSETS.requests.length - 1] === req, 'same Request object passed through: ' + path);
    }
    eq(env.SUBMISSIONS.calls.length, 0, 'no KV access');
  });

  test('default export fetch passes through to ASSETS', async () => {
    const { env } = makeEnv();
    const res = await W.default.fetch(new Request(ORIGIN + '/about.html'), env, makeCtx());
    eq(await res.text(), 'asset /about.html');
  });

  test('/_worker.js is never served (404, ASSETS not called)', async () => {
    const { env } = makeEnv();
    for (const path of ['/_worker.js', '/%5Fworker.js', '/_WORKER.JS', '/_worker.js/', '/_worker.js?x=1']) {
      const res = await W.handle(new Request(ORIGIN + path), env, makeCtx(), {});
      eq(res.status, 404, path);
      assert(!(await res.text()).includes('export default'), 'no source');
    }
    eq(env.ASSETS.requests.length, 0);
  });

  test('unknown /api/ paths -> 404 not_found', async () => {
    const { env } = makeEnv();
    for (const path of ['/api/', '/api/nope', '/api/submissions/', '/api/submissions/x', '/api/admin', '/api/admin/submissions//rom',
      '/api/admin/submissions/abcdef-12345678/other', '/api/admin/submissions/abcdef-12345678/rom/x',
      '/api/admin/', '/api/admin/nope', '/api/admin/constructor', '/api/admin/__proto__', '/api/reports/', '/api/reports/x',
      '/api/bans', '/api/admin/reports//x']) {
      expectError(await call(new Request(ORIGIN + path), env), 404, 'not_found', null);
    }
  });

  test('wrong method -> 405 method_not_allowed with Allow', async () => {
    const { env } = makeEnv();
    let r = await call(new Request(ORIGIN + '/api/submissions'), env);
    expectError(r, 405, 'method_not_allowed'); eq(r.res.headers.get('Allow'), 'POST');
    r = await call(adminRequest('/api/admin/submissions', { method: 'PUT' }), env);
    expectError(r, 405, 'method_not_allowed'); eq(r.res.headers.get('Allow'), 'GET, POST');
    r = await call(adminRequest('/api/admin/submissions/abcdef-12345678', { method: 'PUT' }), env);
    expectError(r, 405, 'method_not_allowed'); eq(r.res.headers.get('Allow'), 'GET, DELETE');
    r = await call(adminRequest('/api/admin/submissions/abcdef-12345678/rom', { method: 'DELETE' }), env);
    expectError(r, 405, 'method_not_allowed');
  });

  test('unexpected exception -> 500 internal with a generic message, details logged', async () => {
    const { env, clock } = makeEnv();
    env.SUBMISSIONS.failWith = new Error('secret-internal-detail');
    let r;
    const logged = await withQuietConsole(async () => { r = await call(await submitRequest(), env, { clock }); });
    expectError(r, 500, 'internal', null);
    assert(!JSON.stringify(r.body).includes('secret-internal-detail'), 'details not leaked');
    assert(logged.some((args) => args.some((a) => String(a).includes('secret-internal-detail'))), 'details logged');
  });
}
