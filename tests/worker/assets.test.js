// Static files. site/_routes.json keeps them away from the worker (and site/_headers sets their
// caching; tests/test_package.py checks both files), so a static path that does reach the worker
// passes through untouched. The admin page is the exception: it is gated on ADMIN_HOST.

export default function register({
  W, test, assert, eq, makeEnv, makeCtx, ORIGIN,
}) {
  function assetEnv(responder) {
    const { env } = makeEnv();
    env.ASSETS.fetch = async (req) => { env.ASSETS.requests.push(req); return responder(new URL(req.url).pathname, req); };
    return env;
  }

  test('static: any non-API path that reaches the worker is ASSETS\' own answer, unchanged', async () => {
    const made = new Map();
    const env = assetEnv((p) => {
      const r = new Response('x', { status: p.endsWith('missing.png') ? 404 : 200, headers: { 'Cache-Control': 'no-cache' } });
      made.set(p, r);
      return r;
    });
    for (const p of ['/games.json', '/index.html', '/', '/play/index.html', '/games/x/x.gbc', '/vendor/binjgb/binjgb.wasm',
      '/games/missing.png', '/administrator', '/adminx/']) {
      const res = await W.handle(new Request(ORIGIN + p), env, makeCtx(), {});
      assert(res === made.get(p), 'same Response object: ' + p);
      eq(res.headers.get('Cache-Control'), 'no-cache', p + ': caching is _headers\' job, not the worker\'s');
    }
  });

  test('admin page: served from ASSETS on any host while ADMIN_HOST is unset, marked noindex and unframeable', async () => {
    const env = assetEnv((p) => new Response(`page ${p}`, { status: 200, headers: { 'Content-Type': 'text/html', ETag: '"a"' } }));
    for (const p of ['/admin/', '/admin/index.html', '/admin/admin.js', '/admin']) {
      const req = new Request(ORIGIN + p);
      const res = await W.handle(req, env, makeCtx(), {});
      eq(res.status, 200, p);
      assert(env.ASSETS.requests[env.ASSETS.requests.length - 1] === req, 'the request itself is passed on');
      eq(await res.text(), `page ${p}`);
      eq(res.headers.get('ETag'), '"a"');
      eq(res.headers.get('X-Robots-Tag'), 'noindex');
      eq(res.headers.get('Content-Security-Policy'), "frame-ancestors 'none'");
      eq(res.headers.get('Referrer-Policy'), 'no-referrer');
    }
    const r304 = await W.handle(new Request(ORIGIN + '/admin/'), assetEnv(() => new Response(null, { status: 304 })), makeCtx(), {});
    eq(r304.status, 304, 'a revalidation stays a 304');
  });

  test('admin page: with ADMIN_HOST set, other hosts get the site\'s 404 page and never the admin files', async () => {
    const env = assetEnv((p) => (p === '/admin-is-not-here'
      ? new Response('<h1>Page not found</h1>', { status: 404, headers: { 'Content-Type': 'text/html' } })
      : new Response(`page ${p}`, { status: 200 })));
    env.ADMIN_HOST = 'Admin.Example.test ';
    for (const p of ['/admin/', '/admin/index.html', '/admin', '/admin/admin.js']) {
      const res = await W.handle(new Request(ORIGIN + p), env, makeCtx(), {});
      eq(res.status, 404, p);
      eq(await res.text(), '<h1>Page not found</h1>');
      eq(new URL(env.ASSETS.requests[env.ASSETS.requests.length - 1].url).pathname, '/admin-is-not-here');
    }
    const ok = await W.handle(new Request('https://admin.example.test/admin/'), env, makeCtx(), {});
    eq(ok.status, 200);
    eq(await ok.text(), 'page /admin/');
    const home = await W.handle(new Request(ORIGIN + '/index.html'), env, makeCtx(), {});
    eq(await home.text(), 'page /index.html', 'the rest of the site is on every host');
  });
}
