// DELETE /api/admin/games/<slug>: a live game taken out as one commit through the GitHub Git Data
// API (a FakeGitHub behind the injected fetch), optionally banning its ROM. The removals in
// tests/admin-cases.json were made by tools/catalog.py; tests/test_remove.py runs them against it
// and the local API.

const CASES = await (await fetch(new URL(`../admin-cases.json?v=${Date.now()}`, import.meta.url))).json();

export default function register({
  W, test, assert, eq, ADMIN_TOKEN, makeEnv, makeRom, makePng, FakeGitHub, adminRequest, cookieRequest, submitRequest,
  call, expectError, withQuietConsole, setCookieOf,
}) {
  const COVER = Uint8Array.from(atob(CASES.cover), (c) => c.charCodeAt(0));
  const GITHUB_TOKEN = 'ghp_test_remove_token_0123456789';
  const romOf = (key) => {
    const spec = CASES.roms[key];
    return makeRom({ size: spec.size, cgb: spec.cgb, title: spec.title, seed: spec.seed });
  };
  const romKeyOf = (sha) => Object.keys(CASES.roms).find((k) => CASES.roms[k].sha256 === sha);
  const catalogText = (name) => CASES.catalogs[name].join('\n');
  const good = CASES.removals.filter((c) => c.catalogAfter);
  const firstOfTwo = good.find((c) => c.name === 'the first of two games'); // star-hopper, then old-game
  const STAR = JSON.parse(catalogText('two')).games[0];
  const decode = (bytes) => new TextDecoder().decode(bytes);
  const same = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);
  /** Paths added, changed or deleted between two `gh.files()` maps. */
  const changed = (before, after) => [...new Set([...before.keys(), ...after.keys()])]
    .filter((p) => !before.has(p) || !after.has(p) || !same(before.get(p), after.get(p))).sort();

  /**
   * A repository holding the catalog and every listed game's ROM and cover, as the real one holds
   * site/, plus `extra` files. A neighbour folder whose name starts the same must survive.
   */
  function repoFiles(text, extra = {}) {
    const files = { 'README.md': '# Brew Retro\n', 'site/index.html': '<!doctype html>', 'site/games.json': text };
    for (const g of JSON.parse(text).games) {
      files[`site/${g.rom.path}`] = romOf(romKeyOf(g.rom.sha256));
      files[`site/${g.cover}`] = COVER;
    }
    return Object.assign(files, extra);
  }

  function setup({ catalog = 'two', text = catalogText(catalog), extra = {}, github = true } = {}) {
    const { env, clock } = makeEnv();
    const gh = new FakeGitHub({ files: repoFiles(text, extra) });
    if (github) Object.assign(env, { GITHUB_TOKEN, GITHUB_REPO: 'owner/repo' });
    return { env, clock, gh };
  }

  /** DELETE with the Bearer token; a `body` goes as JSON (the harness builds JSON requests as POSTs). */
  function removeRequest(slug, body, { token = ADMIN_TOKEN } = {}) {
    const path = `/api/admin/games/${slug}`;
    if (body === undefined) return adminRequest(path, { method: 'DELETE', token });
    const req = adminRequest(path, { json: body, token });
    req.method = 'DELETE';
    return req;
  }
  const remove = (env, clock, gh, slug, body, opts) => call(removeRequest(slug, body, opts), env, { clock, fetchFn: gh.fetch });
  const banKeys = (env) => env.SUBMISSIONS.keysWith('ban:');

  test('remove: removeEntry matches catalog.py remove_entry on every fixture removal, and undoes insertFirstEntry', () => {
    for (const c of good) {
      const text = catalogText(c.catalog);
      const index = JSON.parse(text).games.findIndex((g) => g.slug === c.slug);
      eq(W.removeEntry(text, index), c.catalogAfter.join('\n'), c.name);
    }
    for (const c of CASES.cases.filter((x) => x.expect)) {
      eq(W.removeEntry(W.insertFirstEntry(catalogText(c.catalog), c.expect.entry), 0), catalogText(c.catalog), c.name);
    }
    for (const [text, index] of [[catalogText('two'), 2], [catalogText('two'), -1], [catalogText('empty'), 0], ['[]', 0], ['{"games": {}}', 0]]) {
      let threw = false;
      try { W.removeEntry(text, index); } catch (_) { threw = true; }
      assert(threw, `${text.slice(0, 20)} ${index}`);
    }
  });

  test('remove: fixture removals through the whole route, one commit as remove_game.py makes it', async () => {
    for (const c of CASES.removals) {
      const nested = `site/games/${c.slug}/extra/notes.txt`;
      const neighbour = `site/games/${c.slug}-2/keep.txt`;
      const { env, clock, gh } = setup({ catalog: c.catalog, extra: { [nested]: 'more', [neighbour]: 'keep me' } });
      const before = gh.head;
      const old = gh.files();
      const r = await remove(env, clock, gh, c.slug);
      if (c.error) {
        expectError(r, c.error.status, c.error.code, c.error.field);
        eq(gh.head, before, c.name + ': nothing committed');
        assert(!gh.requests.some((q) => q.method !== 'GET'), c.name + ': nothing written');
        continue;
      }
      const entry = JSON.parse(catalogText(c.catalog)).games.find((g) => g.slug === c.slug);
      eq(r.status, 200, c.name + ' ' + JSON.stringify(r.body));
      eq(r.body, { removed: true, slug: c.slug, title: entry.title, commit: gh.head, banned: false }, c.name);
      const files = gh.files();
      const folder = [...old.keys()].filter((p) => p.startsWith(`site/games/${c.slug}/`)).sort();
      eq(folder, [`site/games/${c.slug}/${c.slug}.gbc`, `site/games/${c.slug}/cover.png`, nested].sort(), c.name + ': the folder as it was');
      eq(changed(old, files), ['site/games.json', ...folder].sort(), c.name + ': exactly these files');
      assert(folder.every((p) => !files.has(p)), c.name + ': every file in the folder deleted');
      eq(decode(files.get('site/games.json')), c.catalogAfter.join('\n'), c.name + ': games.json text, the rest byte for byte');
      eq(gh.text(neighbour), 'keep me', c.name + ': a folder that only starts the same is kept');
      const commit = gh.commits.get(gh.head);
      eq(commit.parents, [before], 'one commit on top of the branch');
      eq(commit.message, `Remove ${entry.title} by ${entry.creator.name}\n\nRemoved from the Brew Retro admin page.`);
      assert(!env.ASSETS.requests.some((q) => new URL(q.url).pathname === '/games.json'), 'catalog read from the commit, not ASSETS');
      eq(banKeys(env), [], 'no ban unless asked');
    }
  });

  test('remove: the requests GitHub sees: token, User-Agent, API version, one tree of deletions, no force', async () => {
    const { env, clock, gh } = setup();
    const before = gh.head;
    eq((await remove(env, clock, gh, 'star-hopper')).status, 200);
    eq(gh.requests.map((q) => `${q.method} ${new URL(q.url).pathname}`), [
      'GET /repos/owner/repo/git/ref/heads/main',
      `GET /repos/owner/repo/git/commits/${before}`,
      'GET /repos/owner/repo/contents/site/games.json',
      'GET /repos/owner/repo/contents/site/games/star-hopper',
      'POST /repos/owner/repo/git/trees',
      'POST /repos/owner/repo/git/commits',
      'PATCH /repos/owner/repo/git/refs/heads/main',
    ]);
    for (const q of gh.requests) {
      eq(q.headers.Authorization, `Bearer ${GITHUB_TOKEN}`);
      eq(q.headers['User-Agent'], 'brew-retro-admin');
      eq(q.headers['X-GitHub-Api-Version'], '2022-11-28');
      eq(new URL(q.url).searchParams.get('ref') ?? before, before, 'everything read at the head commit');
    }
    const tree = gh.requests.find((q) => q.method === 'POST' && q.url.endsWith('/git/trees')).body;
    eq(tree.base_tree, gh.commits.get(before).tree);
    eq(tree.tree.filter((e) => e.sha === null).map((e) => e.path).sort(),
      ['site/games/star-hopper/cover.png', 'site/games/star-hopper/star-hopper.gbc']);
    eq(tree.tree.filter((e) => e.sha !== null).map((e) => e.path), ['site/games.json']);
    eq(gh.requests[gh.requests.length - 1].body, { sha: gh.head, force: false });
  });

  test('remove: a game without a folder in the repository still leaves the catalog', async () => {
    const { env, clock, gh } = setup();
    for (const p of [...gh.files().keys()]) if (p.startsWith('site/games/star-hopper/')) gh.trees.get(gh.commits.get(gh.head).tree).delete(p);
    const r = await remove(env, clock, gh, 'star-hopper');
    eq(r.status, 200, JSON.stringify(r.body));
    eq(gh.text('site/games.json'), firstOfTwo.catalogAfter.join('\n'));
  });

  test('remove: off (503 publish_disabled, no GitHub call) without GITHUB_TOKEN or a well-formed GITHUB_REPO', async () => {
    for (const change of [{ GITHUB_TOKEN: undefined }, { GITHUB_REPO: undefined }, { GITHUB_REPO: 'just-a-name' }, { GITHUB_BRANCH: '../main' }]) {
      const { env, clock, gh } = setup();
      Object.assign(env, change);
      expectError(await remove(env, clock, gh, 'star-hopper', { ban: true }), 503, 'publish_disabled', null);
      eq(gh.requests.length, 0, JSON.stringify(change));
      eq(banKeys(env), []);
    }
  });

  test('remove: GITHUB_BRANCH picks the branch', async () => {
    const { env, clock } = setup();
    const gh = new FakeGitHub({ branch: 'live', files: repoFiles(catalogText('two')) });
    env.GITHUB_BRANCH = 'live';
    eq((await remove(env, clock, gh, 'star-hopper')).status, 200);
    assert(gh.requests.every((q) => !q.url.includes('/heads/main')), 'never main');
  });

  test('remove: the branch moving under it is 409 publish_conflict; nothing removed or banned, a retry works', async () => {
    const { env, clock, gh } = setup();
    gh.intercept = (method) => { if (method === 'PATCH') { gh.intercept = null; gh.pushElsewhere(); } };
    const r = await remove(env, clock, gh, 'star-hopper', { ban: true });
    expectError(r, 409, 'publish_conflict', null);
    assert(r.body.error.message.includes('press Remove again'), r.body.error.message);
    eq(gh.commits.get(gh.head).message, 'elsewhere', 'the other push stands; no force');
    assert(gh.files().has('site/games/star-hopper/star-hopper.gbc'), 'still there');
    eq(banKeys(env), [], 'no ban before the commit landed');
    const again = await remove(env, clock, gh, 'star-hopper', { ban: true });
    eq([again.status, again.body.banned], [200, true]);
    eq(gh.text('README.md'), 'changed elsewhere', 'built on the new head');
    eq(gh.text('site/games.json'), firstOfTwo.catalogAfter.join('\n'));
  });

  test('remove: a retry after a removal that landed is 404 unknown_game and commits nothing', async () => {
    const { env, clock, gh } = setup();
    eq((await remove(env, clock, gh, 'star-hopper')).status, 200);
    const head = gh.head;
    gh.requests.length = 0;
    expectError(await remove(env, clock, gh, 'star-hopper'), 404, 'unknown_game', 'slug');
    eq(gh.head, head);
    assert(!gh.requests.some((q) => q.method !== 'GET'), 'nothing written');
  });

  test('remove: ban: true bans the ROM\'s SHA-256 with the reason, as POST /api/admin/bans does, so it can\'t be sent again', async () => {
    const { env, clock, gh } = setup();
    const r = await remove(env, clock, gh, 'star-hopper', { ban: true, reason: '  “Star Hopper” by Ada Example  ' });
    eq(r.status, 200, JSON.stringify(r.body));
    eq(r.body.banned, true);
    const ban = { at: new Date(clock.now()).toISOString(), reason: '“Star Hopper” by Ada Example' };
    eq(env.SUBMISSIONS.map.get(`ban:${STAR.rom.sha256}`).metadata, ban);
    eq(JSON.parse(await env.SUBMISSIONS.get(`ban:${STAR.rom.sha256}`)), ban);
    const list = await call(adminRequest('/api/admin/bans'), env, { clock });
    eq(list.body, { bans: [{ sha256: STAR.rom.sha256, ...ban }] });
    expectError(await call(await submitRequest({ rom: romOf('hopper'), cover: makePng() }), env, { clock }), 403, 'rom_banned', 'rom');
    // Without a reason the ban has none; ban: false (or no body) bans nothing.
    const two = setup();
    eq((await remove(two.env, two.clock, two.gh, 'old-game', { ban: true })).body.banned, true);
    eq(two.env.SUBMISSIONS.map.get(`ban:${JSON.parse(catalogText('two')).games[1].rom.sha256}`).metadata, { at: new Date(two.clock.now()).toISOString() });
    const three = setup();
    eq((await remove(three.env, three.clock, three.gh, 'star-hopper', { ban: false, reason: 'ignored without ban' })).body.banned, false);
    eq(banKeys(three.env), []);
  });

  test('remove: a game with no valid sha256 is removed anyway and answers banned: false', async () => {
    const games = JSON.parse(catalogText('two')).games;
    games[0].rom.sha256 = 'not-a-hash';
    const text = JSON.stringify({ version: 1, games }, null, 2);
    const { env, clock } = setup();
    const gh = new FakeGitHub({ files: { 'site/games.json': text, 'site/games/star-hopper/cover.png': COVER } });
    const r = await remove(env, clock, gh, 'star-hopper', { ban: true });
    eq([r.status, r.body.removed, r.body.banned], [200, true, false]);
    eq(banKeys(env), []);
    eq(JSON.parse(gh.text('site/games.json')).games.map((g) => g.slug), ['old-game']);
  });

  test('remove: a ban that fails after the commit still reports the removal, with banned: false', async () => {
    const { env, clock, gh } = setup();
    env.SUBMISSIONS.put = async () => { throw new Error('KV down'); };
    let r;
    const logged = await withQuietConsole(async () => { r = await remove(env, clock, gh, 'star-hopper', { ban: true }); });
    eq([r.status, r.body.removed, r.body.banned, r.body.commit], [200, true, false, gh.head]);
    eq(logged.length, 1, 'logged');
  });

  test('remove: the body: ban a boolean, reason as for bans, nothing else; checked before GitHub', async () => {
    const { env, clock, gh } = setup();
    expectError(await remove(env, clock, gh, 'star-hopper', { ban: 'yes' }), 400, 'invalid_field', 'ban');
    expectError(await remove(env, clock, gh, 'star-hopper', { ban: null }), 400, 'invalid_field', 'ban');
    expectError(await remove(env, clock, gh, 'star-hopper', { ban: true, reason: 'x'.repeat(201) }), 400, 'invalid_field', 'reason');
    expectError(await remove(env, clock, gh, 'star-hopper', { ban: true, reason: 7 }), 400, 'invalid_field', 'reason');
    expectError(await remove(env, clock, gh, 'star-hopper', { ban: true, sha256: STAR.rom.sha256 }), 400, 'invalid_field', 'sha256');
    expectError(await remove(env, clock, gh, 'star-hopper', '[]'), 400, 'invalid_field');
    expectError(await remove(env, clock, gh, 'star-hopper', 'x'.repeat(2000)), 413, 'too_large');
    eq(gh.requests.length, 0);
    eq(banKeys(env), []);
    eq((await remove(env, clock, gh, 'star-hopper', {})).status, 200, 'an empty object is fine');
  });

  test('remove: auth, methods and paths', async () => {
    const { env, clock, gh } = setup();
    expectError(await remove(env, clock, gh, 'star-hopper', undefined, { token: null }), 401, 'unauthorized');
    expectError(await remove(env, clock, gh, 'star-hopper', { ban: true }, { token: 'nope-nope-nope-nope' }), 401, 'unauthorized');
    expectError(await remove(env, clock, gh, 'Not_A_Slug', undefined, { token: null }), 401, 'unauthorized', null);
    for (const method of ['GET', 'POST', 'PUT']) {
      const r = await call(adminRequest('/api/admin/games/star-hopper', { method }), env, { clock, fetchFn: gh.fetch });
      expectError(r, 405, 'method_not_allowed');
      eq(r.res.headers.get('Allow'), 'DELETE');
    }
    for (const path of ['/api/admin/games', '/api/admin/games/star-hopper/rom', '/api/admin/games//x']) {
      expectError(await call(adminRequest(path, { method: 'DELETE' }), env, { clock, fetchFn: gh.fetch }), 404, 'not_found', null);
    }
    expectError(await remove(env, clock, gh, 'x'.repeat(49)), 400, 'invalid_field', 'slug');
    expectError(await remove(env, clock, gh, 'star%20hopper'), 400, 'invalid_field', 'slug');
    delete env.SUBMISSIONS;
    expectError(await remove(env, clock, gh, 'star-hopper'), 503, 'storage_unavailable');
    env.ADMIN_TOKEN = 'short';
    expectError(await remove(env, clock, gh, 'star-hopper'), 503, 'admin_disabled');
    eq(gh.requests.length, 0);
  });

  test('remove: from the admin page with the cookie and its own Origin; any other Origin is 403 bad_origin', async () => {
    const { env, clock, gh } = setup();
    const signIn = await call(cookieRequest('/api/admin/session', { method: 'POST', json: { token: env.ADMIN_TOKEN } }), env, { clock });
    const cookie = /^brew_admin=([^;]*);/.exec(setCookieOf(signIn.res))[1];
    eq(signIn.body.publishing, true);
    for (const origin of [null, 'https://evil.example', 'null']) {
      const req = cookieRequest('/api/admin/games/star-hopper', { method: 'DELETE', cookie, origin, json: { ban: true } });
      expectError(await call(req, env, { clock, fetchFn: gh.fetch }), 403, 'bad_origin', null);
    }
    eq(gh.requests.length, 0, 'nothing asked of GitHub');
    eq(banKeys(env), []);
    const r = await call(cookieRequest('/api/admin/games/star-hopper', { method: 'DELETE', cookie, json: { ban: true, reason: 'note' } }), env, { clock, fetchFn: gh.fetch });
    eq([r.status, r.body.banned], [200, true]);
    const bare = await call(cookieRequest('/api/admin/games/old-game', { method: 'DELETE', cookie }), env, { clock, fetchFn: gh.fetch });
    eq([bare.status, bare.body.banned], [200, false]);
  });

  test('remove: GitHub failures are 502 publish_failed naming what to check, never the token; nothing removed or banned', async () => {
    const steps = ['GET /git/ref', 'GET /git/commits', 'GET /contents/site/games.json', 'GET /contents/site/games/star-hopper',
      'POST /git/trees', 'POST /git/commits', 'PATCH /git/refs'];
    for (const step of steps) {
      for (const status of [401, 403, 404, 500, 'network']) {
        if (step === 'GET /contents/site/games/star-hopper' && status === 404) continue; // that is "no folder"
        const { env, clock, gh } = setup();
        const before = gh.head;
        gh.intercept = (method, path) => {
          if (`${method} ${path}`.startsWith(step)) {
            if (status === 'network') throw new TypeError('Failed to fetch');
            return new Response(JSON.stringify({ message: `GitHub says no ${GITHUB_TOKEN}` }), { status });
          }
          return undefined;
        };
        let r;
        await withQuietConsole(async () => { r = await remove(env, clock, gh, 'star-hopper', { ban: true }); });
        expectError(r, 502, 'publish_failed', null);
        const msg = r.body.error.message;
        assert(!msg.includes(GITHUB_TOKEN) && !msg.includes('GitHub says'), 'no token, no GitHub text: ' + msg);
        if (status === 401) assert(msg.includes('GITHUB_TOKEN'), msg);
        if (status === 403) assert(msg.includes('GITHUB_TOKEN') && msg.includes('owner/repo'), msg);
        if (status === 404) assert(msg.includes('GITHUB_REPO') && msg.includes('GITHUB_BRANCH'), msg);
        if (status === 500 || status === 'network') assert(msg.includes('Nothing was removed') && msg.includes('try again'), msg);
        eq(gh.head, before, `${step} ${status}: nothing committed`);
        eq(banKeys(env), [], `${step} ${status}: not banned`);
      }
    }
  });

  test('remove: a games.json that is not a catalog, or a game folder that is a file, stops it with publish_failed', async () => {
    const { env, clock } = setup();
    for (const text of ['not json', '{"version": 1}', '{"games": {}}']) {
      const gh = new FakeGitHub({ files: { 'site/games.json': text } });
      expectError(await remove(env, clock, gh, 'star-hopper'), 502, 'publish_failed', null);
      eq(gh.requests.filter((q) => q.method !== 'GET').length, 0, text);
    }
    const gh = new FakeGitHub({ files: repoFiles(catalogText('two')) });
    gh.intercept = (method, path) => (path === '/contents/site/games/star-hopper'
      ? new Response(JSON.stringify({ type: 'file', path: 'site/games/star-hopper' }), { status: 200 }) : undefined);
    expectError(await remove(env, clock, gh, 'star-hopper'), 502, 'publish_failed', null);
    eq(gh.requests.filter((q) => q.method !== 'GET').length, 0);
  });
}
