// Static asset pass-through: which responses get the one-day Cache-Control.

export default function register({
  W, test, assert, eq, makeEnv, makeCtx, ORIGIN,
}) {
  function assetEnv(responder) {
    const { env } = makeEnv();
    env.ASSETS.fetch = async (req) => { env.ASSETS.requests.push(req); return responder(new URL(req.url).pathname, req); };
    return env;
  }

  test('assets: /vendor/ and /games/ get a one-day Cache-Control, status, body and headers preserved', async () => {
    const env = assetEnv((p) => new Response(`bytes of ${p}`, { status: 200, headers: { 'Content-Type': 'application/wasm', ETag: '"abc"', 'Cache-Control': 'public, max-age=0, must-revalidate' } }));
    for (const p of ['/vendor/binjgb/binjgb.wasm', '/games/meteor-mayhem/meteor-mayhem.gbc', '/games/meteor-mayhem/cover.png']) {
      const res = await W.handle(new Request(ORIGIN + p), env, makeCtx(), {});
      eq(res.status, 200, p);
      eq(res.headers.get('Cache-Control'), 'public, max-age=86400', p);
      eq(res.headers.get('ETag'), '"abc"');
      eq(res.headers.get('Content-Type'), 'application/wasm');
      eq(await res.text(), `bytes of ${p}`);
    }
  });

  test('assets: 206 range and 304 responses keep their status and headers', async () => {
    const env = assetEnv((p, req) => (req.headers.get('If-None-Match')
      ? new Response(null, { status: 304, headers: { ETag: '"abc"' } })
      : new Response('abcd', { status: 206, headers: { 'Content-Range': 'bytes 0-3/32768', 'Content-Length': '4' } })));
    const r206 = await W.handle(new Request(ORIGIN + '/games/x/x.gbc', { headers: { Range: 'bytes=0-3' } }), env, makeCtx(), {});
    eq(r206.status, 206);
    eq(r206.headers.get('Content-Range'), 'bytes 0-3/32768');
    eq(r206.headers.get('Cache-Control'), 'public, max-age=86400');
    eq(await r206.text(), 'abcd');
    const r304 = await W.handle(new Request(ORIGIN + '/vendor/binjgb/binjgb.js', { headers: { 'If-None-Match': '"abc"' } }), env, makeCtx(), {});
    eq(r304.status, 304);
    eq(r304.headers.get('ETag'), '"abc"');
    eq(r304.headers.get('Cache-Control'), 'public, max-age=86400');
  });

  test('assets: games.json, HTML, other paths and non-2xx/304 responses are returned untouched', async () => {
    const made = new Map();
    const env = assetEnv((p) => {
      const status = p.endsWith('missing.png') ? 404 : 200;
      const r = new Response('x', { status, headers: { 'Cache-Control': 'no-cache' } });
      made.set(p, r);
      return r;
    });
    for (const p of ['/games.json', '/index.html', '/game.html', '/', '/play/index.html', '/assets/site.css', '/games/missing.png', '/vendorx/a.js', '/gamesx/a']) {
      const res = await W.handle(new Request(ORIGIN + p), env, makeCtx(), {});
      assert(res === made.get(p), 'same Response object: ' + p);
      eq(res.headers.get('Cache-Control'), 'no-cache', p);
    }
  });
}
