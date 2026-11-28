// POST /api/admin/submissions/<id>/publish: one commit through the GitHub Git Data API (a
// FakeGitHub behind the injected fetch). The cases in tests/admin-cases.json were made by
// tools/add_game.py; tests/test_publish.py runs them against it and the local API.

const CASES = await (await fetch(new URL(`../admin-cases.json?v=${Date.now()}`, import.meta.url))).json();

export default function register({
  W, test, assert, eq, makeEnv, makeRom, FakeGitHub, adminRequest, cookieRequest, call, expectError, withQuietConsole,
  setCookieOf,
}) {
  const COVER = Uint8Array.from(atob(CASES.cover), (c) => c.charCodeAt(0));
  const GITHUB_TOKEN = 'ghp_test_publish_token_0123456789';
  const romOf = (key) => {
    const spec = CASES.roms[key];
    return makeRom({ size: spec.size, cgb: spec.cgb, title: spec.title, seed: spec.seed });
  };
  const catalogText = (name) => CASES.catalogs[name].join('\n');
  const good = CASES.cases.filter((c) => c.expect);

  /** A repository holding the fixture catalog and its games' files, as the real one holds site/. */
  function repoFiles(catalog) {
    const files = { 'README.md': '# Brew Retro\n', 'site/index.html': '<!doctype html>', 'site/games.json': catalog };
    const listed = new Set(JSON.parse(catalog).games.map((g) => g.slug));
    for (const g of CASES.oldGames.filter((o) => listed.has(o.slug))) {
      files[`site/games/${g.slug}/${g.slug}.gbc`] = romOf(g.rom);
      files[`site/games/${g.slug}/cover.png`] = COVER;
    }
    return files;
  }

  async function setup({ catalog = 'one', github = true } = {}) {
    const { env, clock } = makeEnv();
    const gh = new FakeGitHub({ files: repoFiles(catalogText(catalog)) });
    if (github) Object.assign(env, { GITHUB_TOKEN, GITHUB_REPO: 'owner/repo' });
    return { env, clock, gh };
  }

  /** Stores a fixture record, ROM and cover in KV as POST /api/submissions would have. */
  async function seed(env, c, rom = romOf(c.rom)) {
    const r = c.record;
    await env.SUBMISSIONS.put(`rom:${r.id}`, rom);
    await env.SUBMISSIONS.put(`cover:${r.id}`, COVER);
    await env.SUBMISSIONS.put(`sha:${r.rom.sha256}`, r.id);
    await env.SUBMISSIONS.put(`sub:${r.id}`, JSON.stringify(r), { metadata: { title: r.title } });
    return r.id;
  }

  const publish = (env, clock, gh, id, body, opts = {}) => call(
    adminRequest(`/api/admin/submissions/${id}/publish`, Object.assign({ method: 'POST', json: body }, opts)),
    env, { clock, fetchFn: gh.fetch });
  const kvKeysOf = (env, c) => [`sub:${c.record.id}`, `rom:${c.record.id}`, `cover:${c.record.id}`, `sha:${c.record.rom.sha256}`]
    .filter((k) => env.SUBMISSIONS.map.has(k));
  const decode = (bytes) => new TextDecoder().decode(bytes);
  const same = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);

  test('publish: fixture ROMs are built byte for byte as the Python side builds them', async () => {
    for (const [key, spec] of Object.entries(CASES.roms)) eq(await W.sha256Hex(romOf(key)), spec.sha256, key);
  });

  test('publish: slugify and the catalog text edit match add_game.py on every fixture case', () => {
    for (const c of good) {
      eq(W.slugify(c.record.title) === c.expect.slug || c.body.slug === c.expect.slug, true, c.name);
      const after = W.insertFirstEntry(catalogText(c.catalog), c.expect.entry);
      eq(after, c.expect.catalogAfter.join('\n'), c.name);
    }
    eq(W.slugify('★★★'), '');
    eq(W.slugify('  --Hello,   World!--  '), 'hello-world');
    eq(W.slugify('a'.repeat(60)), 'a'.repeat(48), 'no hyphen to cut at');
  });

  test('publish: the admin page\'s live URL name (admin/slug.js) is the worker\'s slugify, and names the public address', async () => {
    const page = await import(`../../site/admin/slug.js?v=${Date.now()}`);
    const titles = [...good.map((c) => c.record.title), '★★★', '  --Hello,   World!--  ', 'a'.repeat(60),
      'Café Ünïcode: Déjà Vu!', `${'word-'.repeat(12)}end`, 'Ⅻ Roman Ⅻ', 'tab\there', 'Ω'];
    for (const t of titles) eq(page.slugify(t), W.slugify(t), t);
    eq(page.slugProblem('star-hopper'), null);
    for (const bad of ['', 'Star', 'a--b', '-a', 'a b', 'x'.repeat(49)]) assert(page.slugProblem(bad), bad);
    const at = (href) => new URL(href);
    eq(page.publicGameUrl('star-hopper', at('https://admin.playbrewretro.com/admin/')), 'https://playbrewretro.com/game.html?g=star-hopper');
    eq(page.publicGameUrl('a', at('http://127.0.0.1:8000/admin/')), 'http://127.0.0.1:8000/game.html?g=a');
  });

  test('publish: fixture cases through the whole route, committed exactly as add_game.py writes them', async () => {
    for (const c of CASES.cases) {
      const { env, clock, gh } = await setup({ catalog: c.catalog });
      const before = gh.head;
      const id = await seed(env, c);
      const r = await publish(env, clock, gh, id, c.body);
      if (c.error) {
        expectError(r, c.error.status, c.error.code, c.error.field);
        eq(gh.head, before, c.name + ': nothing committed');
        eq(kvKeysOf(env, c).length, 4, c.name + ': the submission is kept');
        continue;
      }
      eq(r.status, 200, c.name + ' ' + JSON.stringify(r.body));
      eq(r.body, { published: true, slug: c.expect.slug, commit: gh.head, alreadyPublished: false, updated: false }, c.name);
      const files = gh.files();
      const old = gh.files(before);
      const changed = [...files.keys()].filter((p) => !old.has(p) || !same(old.get(p), files.get(p))).sort();
      eq(changed, [...c.expect.files].sort(), c.name + ': exactly these files');
      eq(decode(files.get('site/games.json')), c.expect.catalogAfter.join('\n'), c.name + ': games.json text');
      const slug = c.expect.slug;
      assert(same(files.get(`site/games/${slug}/${slug}.gbc`), romOf(c.rom)), 'ROM bytes');
      assert(same(files.get(`site/games/${slug}/cover.png`), COVER), 'cover bytes');
      const commit = gh.commits.get(gh.head);
      eq(commit.parents, [before], 'one commit on top of the branch');
      eq(commit.message, `Add ${c.expect.entry.title} by ${c.expect.entry.creator.name}\n\nPublished from the Brew Retro admin page (submission ${id}).`);
      eq(kvKeysOf(env, c), [], c.name + ': removed from the queue, as review.py approve does');
      assert(!env.ASSETS.requests.some((q) => new URL(q.url).pathname === '/games.json'), 'catalog read from the commit, not ASSETS');
      for (const [path, bytes] of files) assert(!decode(bytes).includes('private-person@example.com'), 'no contact email in ' + path);
    }
  });

  test('publish: the requests GitHub sees: token, User-Agent, API version, no force, nothing but api.github.com', async () => {
    const c = good[0];
    const { env, clock, gh } = await setup();
    await publish(env, clock, gh, await seed(env, c), c.body);
    eq(gh.requests.map((q) => `${q.method} ${new URL(q.url).pathname}`), [
      'GET /repos/owner/repo/git/ref/heads/main',
      `GET /repos/owner/repo/git/commits/${gh.commits.get(gh.head).parents[0]}`,
      'GET /repos/owner/repo/contents/site/games.json',
      'GET /repos/owner/repo/contents/site/games/star-hopper',
      'POST /repos/owner/repo/git/blobs',
      'POST /repos/owner/repo/git/blobs',
      'POST /repos/owner/repo/git/trees',
      'POST /repos/owner/repo/git/commits',
      'PATCH /repos/owner/repo/git/refs/heads/main',
    ]);
    for (const q of gh.requests) {
      eq(q.headers.Authorization, `Bearer ${GITHUB_TOKEN}`);
      eq(q.headers['User-Agent'], 'brew-retro-admin');
      eq(q.headers['X-GitHub-Api-Version'], '2022-11-28');
    }
    eq(gh.requests[gh.requests.length - 1].body, { sha: gh.head, force: false });
  });

  test('publish: off (503 publish_disabled, no GitHub call) without GITHUB_TOKEN or a well-formed GITHUB_REPO', async () => {
    const c = good[0];
    for (const change of [{ GITHUB_TOKEN: undefined }, { GITHUB_REPO: undefined }, { GITHUB_REPO: 'just-a-name' },
      { GITHUB_REPO: 'owner/repo/extra' }, { GITHUB_BRANCH: '../main' }, { GITHUB_TOKEN: '' }]) {
      const { env, clock, gh } = await setup();
      Object.assign(env, change);
      const r = await publish(env, clock, gh, await seed(env, c), c.body);
      expectError(r, 503, 'publish_disabled', null);
      eq(gh.requests.length, 0, JSON.stringify(change));
      eq(kvKeysOf(env, c).length, 4);
    }
  });

  test('publish: GITHUB_BRANCH picks the branch', async () => {
    const c = good[0];
    const { env, clock } = await setup();
    const gh = new FakeGitHub({ branch: 'live', files: repoFiles(catalogText('one')) });
    env.GITHUB_BRANCH = 'live';
    eq((await publish(env, clock, gh, await seed(env, c), c.body)).status, 200);
    assert(gh.requests.every((q) => !q.url.includes('/heads/main')), 'never main');
  });

  test('publish: the branch moving under it is 409 publish_conflict; nothing lost, a retry works', async () => {
    const c = good[0];
    const { env, clock, gh } = await setup();
    const id = await seed(env, c);
    gh.intercept = (method) => { if (method === 'PATCH') { gh.intercept = null; gh.pushElsewhere(); } };
    const r = await publish(env, clock, gh, id, c.body);
    expectError(r, 409, 'publish_conflict', null);
    assert(r.body.error.message.includes('again'), 'says to retry');
    eq(gh.commits.get(gh.head).message, 'elsewhere', 'the other push stands; no force');
    eq(kvKeysOf(env, c).length, 4, 'submission kept');
    const again = await publish(env, clock, gh, id, c.body);
    eq(again.status, 200);
    eq(gh.text('README.md'), 'changed elsewhere', 'built on the new head');
    eq(gh.text('site/games.json'), c.expect.catalogAfter.join('\n'));
  });

  test('publish: GitHub failures are 502 publish_failed naming what to check, never the token', async () => {
    const c = good[0];
    const steps = ['GET /git/ref', 'GET /git/commits', 'GET /contents/site/games.json', 'POST /git/blobs', 'POST /git/trees', 'POST /git/commits', 'PATCH /git/refs'];
    for (const step of steps) {
      for (const status of [401, 403, 404, 500, 'network']) {
        const { env, clock, gh } = await setup();
        const before = gh.head;
        gh.intercept = (method, path) => {
          if (`${method} ${path}`.startsWith(step)) {
            if (status === 'network') throw new TypeError('Failed to fetch');
            return new Response(JSON.stringify({ message: `GitHub says no ${GITHUB_TOKEN}` }), { status });
          }
          return undefined;
        };
        let r;
        await withQuietConsole(async () => { r = await publish(env, clock, gh, await seed(env, c), c.body); });
        expectError(r, 502, 'publish_failed', null);
        const msg = r.body.error.message;
        assert(!msg.includes(GITHUB_TOKEN) && !msg.includes('GitHub says'), 'no token, no GitHub text: ' + msg);
        if (status === 401) assert(msg.includes('GITHUB_TOKEN'), msg);
        if (status === 403) assert(msg.includes('GITHUB_TOKEN') && msg.includes('owner/repo'), msg);
        if (status === 404) assert(msg.includes('GITHUB_REPO') && msg.includes('GITHUB_BRANCH'), msg);
        if (status === 500 || status === 'network') assert(msg.includes('try again'), msg);
        eq(gh.head, before, `${step} ${status}: nothing committed`);
        eq(kvKeysOf(env, c).length, 4, `${step} ${status}: kept`);
      }
    }
  });

  test('publish: a retry after a commit whose clean-up failed finishes the clean-up and adds nothing', async () => {
    const c = good[0];
    const { env, clock, gh } = await setup();
    const id = await seed(env, c);
    const realDelete = env.SUBMISSIONS.delete.bind(env.SUBMISSIONS);
    env.SUBMISSIONS.delete = async () => { throw new Error('KV down'); };
    let r;
    await withQuietConsole(async () => { r = await publish(env, clock, gh, id, c.body); });
    expectError(r, 500, 'internal');
    const head = gh.head;
    eq(gh.text('site/games.json'), c.expect.catalogAfter.join('\n'), 'the commit landed');
    env.SUBMISSIONS.delete = realDelete;
    gh.requests.length = 0;
    const again = await publish(env, clock, gh, id, { addedAt: '2027-01-01', slug: 'another-name' });
    eq(again.status, 200);
    eq(again.body, { published: true, slug: 'star-hopper', commit: head, alreadyPublished: true, updated: false });
    eq(gh.head, head, 'no second commit');
    assert(!gh.requests.some((q) => q.method !== 'GET'), 'no blobs, trees or commits');
    eq(kvKeysOf(env, c), []);
  });

  test('publish: a folder already in the repository takes the slug (409 slug_taken), as add_game.py', async () => {
    const c = good[0];
    const { env, clock } = await setup();
    const gh = new FakeGitHub({ files: { ...repoFiles(catalogText('one')), 'site/games/star-hopper/notes.txt': 'left over' } });
    expectError(await publish(env, clock, gh, await seed(env, c), c.body), 409, 'slug_taken', 'slug');
  });

  test('publish: an empty POST uses the title\'s slug and today\'s UTC date', async () => {
    const c = good[1];
    const { env, clock, gh } = await setup();
    const req = adminRequest(`/api/admin/submissions/${await seed(env, c)}/publish`, { method: 'POST' });
    const r = await call(req, env, { clock, fetchFn: gh.fetch });
    eq([r.status, r.body.slug], [200, 'cafe-senor-unicode-quest']);
    eq(JSON.parse(gh.text('site/games.json')).games[0].addedAt, '2026-11-13');
  });

  test('publish: a stored ROM that does not match its record, or text that fails the rules, is 422', async () => {
    const c = good[0];
    let { env, clock, gh } = await setup();
    const rom = romOf(c.rom);
    rom[0x200] ^= 1;
    let r = await publish(env, clock, gh, await seed(env, c, rom), c.body);
    expectError(r, 422, 'invalid_submission', null);
    assert(r.body.error.message.includes('does not match its record'));
    ({ env, clock, gh } = await setup());
    const bad = JSON.parse(JSON.stringify(c));
    bad.record.creator.url = 'http://example.com/plain';
    r = await publish(env, clock, gh, await seed(env, bad), c.body);
    expectError(r, 422, 'invalid_submission', null);
    assert(r.body.error.message.includes('creatorUrl'));
    eq(gh.requests.length, 0, 'checked before GitHub');
  });

  test('publish: a games.json that is not a catalog stops it with publish_failed', async () => {
    const c = good[0];
    const { env, clock } = await setup();
    for (const text of ['not json', '{"version": 1}', '{"games": {}}']) {
      const gh = new FakeGitHub({ files: { 'site/games.json': text } });
      expectError(await publish(env, clock, gh, await seed(env, c), c.body), 502, 'publish_failed');
    }
  });

  test('publish: methods, ids, a missing submission and the body', async () => {
    const { env, clock, gh } = await setup();
    let r = await call(adminRequest('/api/admin/submissions/abcdef-12345678/publish'), env, { clock, fetchFn: gh.fetch });
    expectError(r, 405, 'method_not_allowed');
    eq(r.res.headers.get('Allow'), 'POST');
    expectError(await publish(env, clock, gh, 'NOT-AN-ID', {}), 404, 'not_found');
    expectError(await publish(env, clock, gh, 'abcdef-12345678', {}), 404, 'not_found');
    expectError(await publish(env, clock, gh, 'abcdef-12345678', { slug: 'ok', extra: 1 }), 400, 'invalid_field', 'extra');
    expectError(await publish(env, clock, gh, 'abcdef-12345678', { slug: null }), 400, 'invalid_field', 'slug');
    expectError(await publish(env, clock, gh, 'abcdef-12345678', { slug: 'x'.repeat(49) }), 400, 'invalid_field', 'slug');
    for (const addedAt of ['2026-13-01', '0000-01-01', '2026-1-1', 20261114, null]) {
      expectError(await publish(env, clock, gh, 'abcdef-12345678', { addedAt }), 400, 'invalid_field', 'addedAt');
    }
    expectError(await publish(env, clock, gh, 'abcdef-12345678', 'x'.repeat(2000)), 413, 'too_large');
    eq(gh.requests.length, 0);
  });

  test('publish: from the admin page with the cookie and its own Origin', async () => {
    const c = good[0];
    const { env, clock, gh } = await setup();
    const id = await seed(env, c);
    const signIn = await call(cookieRequest('/api/admin/session', { method: 'POST', json: { token: env.ADMIN_TOKEN } }), env, { clock });
    const cookie = /^brew_admin=([^;]*);/.exec(setCookieOf(signIn.res))[1];
    eq(signIn.body.publishing, true);
    const r = await call(cookieRequest(`/api/admin/submissions/${id}/publish`, { method: 'POST', cookie, json: c.body }), env, { clock, fetchFn: gh.fetch });
    eq(r.status, 200);
  });

  test('bytesToBase64 and its chunked-btoa fallback give the same text as one btoa, at every chunk edge and 4 MiB', () => {
    const one = (bytes) => { let s = ''; for (const b of bytes) s += String.fromCharCode(b); return btoa(s); };
    const random = (n) => { const b = new Uint8Array(n); for (let i = 0; i < n; i += 65536) crypto.getRandomValues(b.subarray(i, i + 65536)); return b; };
    for (const n of [0, 1, 2, 3, 4, 24575, 24576, 24577, 49152, 100000]) {
      const b = random(n);
      eq(W.bytesToBase64(b), one(b), String(n));
      eq(W.chunkedBase64(b), one(b), 'chunked ' + n);
    }
    const big = random(4 * 1024 * 1024);
    for (const encode of [W.bytesToBase64, W.chunkedBase64]) {
      const t = performance.now();
      const text = encode(big);
      console.log(`${encode.name}: 4 MiB in ${(performance.now() - t).toFixed(1)} ms`);
      eq(text.length, 4 * Math.ceil(big.length / 3));
      assert(same(Uint8Array.from(atob(text), (c) => c.charCodeAt(0)), big), 'round trip');
    }
  });

  test('locateGamesArray / insertFirstEntry refuse catalogs they cannot edit safely', () => {
    for (const text of ['[]', '{"version": 1}', '{"games": {}}', '{"games": [', '{"a": "unterminated']) {
      let threw = false;
      try { W.insertFirstEntry(text, good[0].expect.entry); } catch (_) { threw = true; }
      assert(threw, text);
    }
    eq(W.locateGamesArray('{"x": [1, {"games": 2}], "games": [ {"a": "]"} , 3 ]}').elements.length, 2);
  });
}
