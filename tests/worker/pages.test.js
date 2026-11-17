// The game page for link previews and search engines: /game.html and /game are game.html with
// the game's own <head> (gameHead between the page-meta comments). The cases in
// tests/page-meta-cases.json were made by tools/pagemeta.py; tests/test_pagemeta.py runs them
// against it, so the worker and the local preview write the same bytes.
const CASES = await (await fetch(new URL(`../page-meta-cases.json?v=${Date.now()}`, import.meta.url))).json();

export default function register({
  W, test, assert, eq, makeEnv, makeCtx, makeClock, ORIGIN, withQuietConsole,
}) {
  /** An env whose ASSETS serves `page` at /game (404 at /game.html, as Pages' redirect is not a 200)
   * and `games` as games.json; `over(path, req)` may answer first. */
  function pageEnv({ page = CASES.template, games = CASES.games, over } = {}) {
    W.resetPageState();
    const { env } = makeEnv();
    env.ASSETS.fetch = async (req) => {
      env.ASSETS.requests.push(req);
      const path = new URL(req.url).pathname;
      const answer = over ? await over(path, req) : undefined;
      if (answer) return answer;
      if (path === '/games.json') return new Response(JSON.stringify({ version: 1, games }), { headers: { 'Content-Type': 'application/json' } });
      if (path === '/game' && page !== null) {
        return new Response(page, { headers: { 'Content-Type': 'text/html; charset=utf-8', ETag: '"abc"', 'X-Pages-Header': 'kept' } });
      }
      if (path === '/game.html') return new Response(null, { status: 308, headers: { Location: '/game' } });
      return new Response('<h1>Page not found</h1>', { status: 404, headers: { 'Content-Type': 'text/html' } });
    };
    return env;
  }
  const paths = (env) => env.ASSETS.requests.map((r) => new URL(r.url).pathname);
  const get = (env, url, deps = {}, init) => W.handle(new Request(url, init), env, makeCtx(), deps);

  test('pages: gameHead writes exactly the head tools/pagemeta.py writes, for every shared case', async () => {
    eq(W.PUBLIC_ORIGIN, 'https://playbrewretro.com');
    for (const c of CASES.cases) {
      const game = CASES.games.find((g) => g.slug === c.slug);
      eq(W.gameHead(game), c.head, c.name);
      eq(W.injectHead(CASES.template, c.head), c.page, c.name);
    }
  });

  test('pages: a known game gets its own head, at /game.html and /game, with a short public cache', async () => {
    for (const c of CASES.cases) {
      for (const path of ['/game.html', '/game']) {
        const env = pageEnv();
        const res = await get(env, `${ORIGIN}${path}?g=${c.slug}`);
        eq(res.status, 200, path);
        eq(await res.text(), c.page, `${c.name} at ${path}`);
        eq(res.headers.get('Cache-Control'), 'public, max-age=300');
        eq(res.headers.get('Content-Type'), 'text/html; charset=utf-8');
        eq(res.headers.get('X-Robots-Tag'), null, 'indexable');
        eq(res.headers.get('ETag'), null, 'the static file\'s ETag does not describe this body');
        eq(res.headers.get('X-Pages-Header'), 'kept', 'the static file\'s other headers are kept');
        eq(paths(env), ['/game', '/games.json'], 'the page from /game, never the redirecting /game.html');
      }
    }
  });

  test('pages: the known game\'s head is in the page once, in place of the site-wide block', async () => {
    const c = CASES.cases[0];
    const html = await (await get(pageEnv(), `${ORIGIN}/game.html?g=${c.slug}&utm_source=x`)).text();
    assert(html.includes(`<title>Star Hopper by Ada Example — Brew Retro</title>`), 'title');
    assert(html.includes('<link rel="canonical" href="https://playbrewretro.com/game.html?g=star-hopper">'), 'canonical without the extra query');
    assert(html.includes('<meta property="og:image" content="https://playbrewretro.com/cards/star-hopper.png">'), 'card');
    eq(html.split('<title>').length, 2, 'one title');
    eq(html.split('og:title').length, 2, 'one og:title');
    assert(!html.includes('content="Brew Retro">\n  <!-- /page-meta -->'), 'the default tags are gone');
    const ld = JSON.parse(/<script type="application\/ld\+json">(.*?)<\/script>/.exec(html)[1]);
    eq(ld['@type'], 'VideoGame');
    eq(ld.genre, ['Platformer', 'RPG']);
    eq(ld.author, { '@type': 'Person', name: 'Ada Example', url: 'https://example.com/ada' });
  });

  test('pages: hostile titles and descriptions stay text: nothing breaks out of an attribute, the title or the JSON', async () => {
    const c = CASES.cases.find((x) => x.slug === 'hostile');
    const html = await (await get(pageEnv(), `${ORIGIN}/game.html?g=hostile`)).text();
    eq(html, c.page);
    assert(!html.includes('<script>alert'), 'no live script element');
    assert(!html.includes('<img src=x'), 'no live img element');
    eq(html.split('<script').length - 1, CASES.template.split('<script').length, 'exactly one added script element (the JSON)');
    const ld = JSON.parse(/<script type="application\/ld\+json">(.*?)<\/script>/s.exec(html)[1]);
    const game = CASES.games.find((g) => g.slug === 'hostile');
    eq(ld.name, game.title, 'the JSON still reads back as the exact title');
    eq(ld.description, game.description);
    eq(ld.author.url, undefined, 'a javascript: creator link is left out');
    assert(html.includes('$&amp; $&#39; $1'), 'replacement patterns are written as typed');
  });

  test('pages: an unknown, missing or malformed slug gets the page unchanged, marked noindex', async () => {
    for (const slug of CASES.unknown) {
      const res = await get(pageEnv(), `${ORIGIN}/game.html?g=${encodeURIComponent(slug)}`);
      eq(res.status, 200, slug);
      eq(await res.text(), CASES.template, slug);
      eq(res.headers.get('X-Robots-Tag'), 'noindex', slug);
    }
    const bare = await get(pageEnv(), `${ORIGIN}/game`);
    eq(await bare.text(), CASES.template, 'no ?g at all');
    eq(bare.headers.get('X-Robots-Tag'), 'noindex');
    // An entry without what a head needs is treated as unknown.
    const broken = pageEnv({ games: [{ slug: 'odd', title: 'Odd' }, { slug: 'odd2', title: 'Odd', creator: { name: 1 } }] });
    for (const slug of ['odd', 'odd2']) {
      eq(await (await get(broken, `${ORIGIN}/game.html?g=${slug}`)).text(), CASES.template, slug);
    }
  });

  test('pages: on the admin host the page is marked noindex; on other hosts it is not', async () => {
    const env = pageEnv();
    env.ADMIN_HOST = 'Admin.Example.test ';
    const admin = await get(env, 'https://admin.example.test/game.html?g=star-hopper');
    eq(admin.headers.get('X-Robots-Tag'), 'noindex');
    eq(await admin.text(), CASES.cases[0].page, 'same tags (the canonical names the public site)');
    const pub = await get(env, `${ORIGIN}/game.html?g=star-hopper`);
    eq(pub.headers.get('X-Robots-Tag'), null);
  });

  test('pages: the page and games.json are read once a minute per isolate, not on every view', async () => {
    const env = pageEnv();
    const clock = makeClock();
    for (let i = 0; i < 5; i++) await get(env, `${ORIGIN}/game.html?g=star-hopper`, { now: clock.now });
    eq(paths(env), ['/game', '/games.json']);
    clock.t += 59 * 1000;
    await get(env, `${ORIGIN}/game.html?g=bare`, { now: clock.now });
    eq(paths(env).length, 2, 'still cached');
    clock.t += 2 * 1000;
    await get(env, `${ORIGIN}/game.html?g=star-hopper`, { now: clock.now });
    eq(paths(env), ['/game', '/games.json', '/game', '/games.json'], 'read again after a minute');
    const other = pageEnv(); // a new ASSETS binding starts fresh
    await get(other, `${ORIGIN}/game.html?g=star-hopper`, { now: clock.now });
    eq(paths(other), ['/game', '/games.json']);
  });

  test('pages: games.json failing serves the page with its site-wide tags, and is not cached', async () => {
    let fail = true;
    const env = pageEnv({ over: (p) => (p === '/games.json' && fail ? new Response('nope', { status: 500 }) : null) });
    let res;
    const logged = await withQuietConsole(async () => { res = await get(env, `${ORIGIN}/game.html?g=star-hopper`); });
    eq(res.status, 200);
    eq(await res.text(), CASES.template);
    eq(res.headers.get('X-Robots-Tag'), 'noindex');
    assert(logged.length > 0, 'logged');
    fail = false;
    eq(await (await get(env, `${ORIGIN}/game.html?g=star-hopper`)).text(), CASES.cases[0].page, 'the next view tries again');
  });

  test('pages: when /game is not a page, /game.html is tried; without either, ASSETS answers as before', async () => {
    const env = pageEnv({
      page: null,
      over: (p) => (p === '/game.html' ? new Response(CASES.template, { headers: { 'Content-Type': 'text/html' } }) : null),
    });
    eq(await (await get(env, `${ORIGIN}/game?g=star-hopper`)).text(), CASES.cases[0].page);
    eq(paths(env), ['/game', '/game.html', '/games.json']);

    const none = pageEnv({ page: null });
    const req = new Request(`${ORIGIN}/game.html?g=star-hopper`);
    const res = await W.handle(req, none, makeCtx(), {});
    eq(res.status, 308, 'Pages\' own answer');
    assert(none.ASSETS.requests[none.ASSETS.requests.length - 1] === req, 'the request itself is passed on');
    assert(!paths(none).includes('/games.json'), 'no catalog read without a page');
  });

  test('pages: a page without the page-meta comments is served unchanged', async () => {
    const page = '<!doctype html><title>Game</title>';
    const res = await get(pageEnv({ page }), `${ORIGIN}/game.html?g=star-hopper`);
    eq(await res.text(), page);
    eq(res.headers.get('X-Robots-Tag'), 'noindex');
    eq(W.injectHead('<!-- /page-meta --> <!-- page-meta -->', 'x'), null, 'the end must come after the start');
  });

  test('pages: HEAD has the headers and no body; other methods go to ASSETS untouched', async () => {
    const head = await get(pageEnv(), `${ORIGIN}/game.html?g=star-hopper`, {}, { method: 'HEAD' });
    eq(head.status, 200);
    eq(head.headers.get('Cache-Control'), 'public, max-age=300');
    eq(await head.text(), '');
    const env = pageEnv();
    const made = new Response('static 405', { status: 405 });
    env.ASSETS.fetch = async (req) => { env.ASSETS.requests.push(req); return made; };
    for (const method of ['POST', 'PUT', 'DELETE']) {
      const res = await W.handle(new Request(`${ORIGIN}/game.html?g=star-hopper`, { method }), env, makeCtx(), {});
      assert(res === made, method);
    }
  });

  test('pages: an ASSETS failure falls back to the static file, never a 500', async () => {
    const env = pageEnv();
    const req = new Request(`${ORIGIN}/game.html?g=star-hopper`);
    const fallback = new Response('static page');
    env.ASSETS.fetch = async (r) => { if (r === req) return fallback; throw new Error('assets down'); };
    let res;
    const logged = await withQuietConsole(async () => { res = await W.handle(req, env, makeCtx(), {}); });
    assert(res === fallback, 'the static answer');
    assert(logged.length > 0, 'logged');
  });

  test('pages: other paths are not game pages', async () => {
    const env = pageEnv();
    for (const p of ['/game.htm', '/games', '/game/', '/play/index.html?g=star-hopper', '/GAME.html']) {
      const req = new Request(ORIGIN + p);
      await W.handle(req, env, makeCtx(), {});
      assert(env.ASSETS.requests[env.ASSETS.requests.length - 1] === req, 'passed through: ' + p);
    }
  });
}
