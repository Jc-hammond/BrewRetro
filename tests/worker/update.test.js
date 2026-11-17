// Publishing a new version of a live game: POST /api/admin/submissions/<id>/publish for a record
// that `updates` a slug, one commit through the GitHub Git Data API (a FakeGitHub behind the
// injected fetch) that replaces the game's ROM, cover and entry. The `updates` cases in
// tests/admin-cases.json were made by tools/add_game.py plan_update; tests/test_publish.py runs
// them against it and the local API.

const CASES = await (await fetch(new URL(`../admin-cases.json?v=${Date.now()}`, import.meta.url))).json();

export default function register({
  W, test, assert, eq, makeEnv, makeRom, FakeGitHub, adminRequest, call, expectError, withQuietConsole,
}) {
  const COVER = Uint8Array.from(atob(CASES.cover), (c) => c.charCodeAt(0));
  const NEW_COVER = Uint8Array.from(atob(CASES.updateCover), (c) => c.charCodeAt(0));
  const GITHUB_TOKEN = 'ghp_test_update_token_0123456789';
  const romOf = (key) => {
    const spec = CASES.roms[key];
    return makeRom({ size: spec.size, cgb: spec.cgb, title: spec.title, seed: spec.seed });
  };
  const keyOfSha = (sha) => Object.keys(CASES.roms).find((k) => CASES.roms[k].sha256 === sha);
  const catalogText = (name) => CASES.catalogs[name].join('\n');
  const good = CASES.updates.filter((c) => c.expect);
  const gone = CASES.updates.find((c) => c.error);
  const decode = (bytes) => new TextDecoder().decode(bytes);
  const same = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);

  /** The repository: the fixture catalog and every listed game's ROM and (old) cover. */
  function repoFiles(catalog, { coverName = 'cover.png' } = {}) {
    const files = { 'README.md': '# Brew Retro\n', 'site/games.json': catalog };
    for (const g of JSON.parse(catalog).games) {
      files[`site/games/${g.slug}/${g.slug}.gbc`] = romOf(keyOfSha(g.rom.sha256));
      files[`site/games/${g.slug}/${coverName}`] = COVER;
    }
    return files;
  }

  function setup(catalog, opts) {
    const { env, clock } = makeEnv();
    Object.assign(env, { GITHUB_TOKEN, GITHUB_REPO: 'owner/repo' });
    return { env, clock, gh: new FakeGitHub({ files: repoFiles(catalog, opts) }) };
  }

  async function seed(env, c) {
    const r = c.record;
    await env.SUBMISSIONS.put(`rom:${r.id}`, romOf(c.rom));
    await env.SUBMISSIONS.put(`cover:${r.id}`, NEW_COVER);
    await env.SUBMISSIONS.put(`sha:${r.rom.sha256}`, r.id);
    await env.SUBMISSIONS.put(`sub:${r.id}`, JSON.stringify(r), { metadata: { title: r.title, updates: r.updates } });
    return r.id;
  }

  const publish = (env, clock, gh, id, body) => call(
    adminRequest(`/api/admin/submissions/${id}/publish`, body === undefined ? { method: 'POST' } : { method: 'POST', json: body }),
    env, { clock, fetchFn: gh.fetch });
  const kvKeysOf = (env, c) => [`sub:${c.record.id}`, `rom:${c.record.id}`, `cover:${c.record.id}`, `sha:${c.record.rom.sha256}`]
    .filter((k) => env.SUBMISSIONS.map.has(k));

  test('update: replaceEntry matches catalog.py replace_entry on every fixture case', () => {
    for (const c of good) {
      const text = catalogText(c.catalog);
      const index = JSON.parse(text).games.findIndex((g) => g.slug === c.expect.slug);
      eq(W.replaceEntry(text, index, c.expect.entry), c.expect.catalogAfter.join('\n'), c.name);
    }
    let threw = false;
    try { W.replaceEntry(catalogText('one'), 1, good[0].expect.entry); } catch (_) { threw = true; }
    assert(threw, 'no entry at that index');
  });

  test('update: fixture cases through the whole route, one commit as add_game.py plan_update writes it', async () => {
    for (const c of CASES.updates) {
      const { env, clock, gh } = setup(catalogText(c.catalog));
      const before = gh.head;
      const id = await seed(env, c);
      const r = await publish(env, clock, gh, id, c.body);
      if (c.error) {
        expectError(r, c.error.status, c.error.code, c.error.field);
        assert(r.body.error.message.includes('new game'), 'says what to do instead');
        eq(gh.head, before, c.name + ': nothing committed');
        eq(kvKeysOf(env, c).length, 4, c.name + ': kept, to publish as a new game');
        continue;
      }
      eq(r.status, 200, c.name + ' ' + JSON.stringify(r.body));
      eq(r.body, { published: true, slug: c.expect.slug, commit: gh.head, alreadyPublished: false, updated: true }, c.name);
      const files = gh.files();
      const old = gh.files(before);
      const changed = [...files.keys()].filter((p) => !old.has(p) || !same(old.get(p), files.get(p))).sort();
      eq(changed, [...c.expect.files].sort(), c.name + ': exactly these files');
      eq([...old.keys()].filter((p) => !files.has(p)), [], 'nothing deleted');
      eq(decode(files.get('site/games.json')), c.expect.catalogAfter.join('\n'), c.name + ': games.json text');
      const slug = c.expect.slug;
      assert(same(files.get(`site/games/${slug}/${slug}.gbc`), romOf(c.rom)), 'ROM bytes');
      assert(same(files.get(`site/games/${slug}/cover.png`), NEW_COVER), 'cover bytes');
      const commit = gh.commits.get(gh.head);
      eq(commit.parents, [before], 'one commit on top of the branch');
      eq(commit.message, `Update ${c.expect.entry.title} by ${c.expect.entry.creator.name}\n\nPublished from the Brew Retro admin page (submission ${id}, a new version of ${slug}).`);
      eq(kvKeysOf(env, c), [], c.name + ': removed from the queue, as for a new game');
      const entry = JSON.parse(decode(files.get('site/games.json'))).games.find((g) => g.slug === slug);
      const was = JSON.parse(catalogText(c.catalog)).games.find((g) => g.slug === slug);
      eq([entry.slug, entry.addedAt, entry.updatedAt], [was.slug, was.addedAt, c.body.updatedAt], 'slug and addedAt kept');
      for (const [path, bytes] of files) assert(!decode(bytes).includes('private-person@example.com'), 'no contact email in ' + path);
    }
  });

  test('update: the requests GitHub sees, the folder listed before writing, never forced', async () => {
    const c = good[0];
    const { env, clock, gh } = setup(catalogText(c.catalog));
    await publish(env, clock, gh, await seed(env, c), c.body);
    eq(gh.requests.map((q) => `${q.method} ${new URL(q.url).pathname}`), [
      'GET /repos/owner/repo/git/ref/heads/main',
      `GET /repos/owner/repo/git/commits/${gh.commits.get(gh.head).parents[0]}`,
      'GET /repos/owner/repo/contents/site/games.json',
      'GET /repos/owner/repo/contents/site/games/old-game',
      'POST /repos/owner/repo/git/blobs',
      'POST /repos/owner/repo/git/blobs',
      'POST /repos/owner/repo/git/trees',
      'POST /repos/owner/repo/git/commits',
      'PATCH /repos/owner/repo/git/refs/heads/main',
    ]);
    eq(gh.requests[gh.requests.length - 1].body, { sha: gh.head, force: false });
    assert(!env.ASSETS.requests.some((q) => new URL(q.url).pathname === '/games.json'), 'catalog read from the commit, not ASSETS');
  });

  test('update: an empty POST is updated today (UTC); addedAt is kept', async () => {
    const c = good[0];
    const { env, clock, gh } = setup(catalogText(c.catalog));
    const r = await publish(env, clock, gh, await seed(env, c));
    eq([r.status, r.body.updated], [200, true]);
    const entry = JSON.parse(gh.text('site/games.json')).games.find((g) => g.slug === 'old-game');
    eq([entry.addedAt, entry.updatedAt], ['2026-11-01', '2026-11-13']);
  });

  test('update: a retry after an update whose clean-up failed finishes it and commits nothing more', async () => {
    const c = good[0];
    const { env, clock, gh } = setup(catalogText(c.catalog));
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
    const again = await publish(env, clock, gh, id, { updatedAt: '2027-01-01' });
    eq(again.body, { published: true, slug: 'old-game', commit: head, alreadyPublished: true, updated: true });
    eq(gh.head, head, 'no second commit');
    assert(!gh.requests.some((q) => q.method !== 'GET'), 'no blobs, trees or commits');
    eq(kvKeysOf(env, c), []);
  });

  test('update: the branch moving under it is 409 publish_conflict, worded for Publish update; a retry works', async () => {
    const c = good[0];
    const { env, clock, gh } = setup(catalogText(c.catalog));
    const id = await seed(env, c);
    gh.intercept = (method) => { if (method === 'PATCH') { gh.intercept = null; gh.pushElsewhere(); } };
    const r = await publish(env, clock, gh, id, c.body);
    expectError(r, 409, 'publish_conflict', null);
    assert(r.body.error.message.includes('Nothing was updated; press Publish update again.'), r.body.error.message);
    eq(gh.commits.get(gh.head).message, 'elsewhere', 'the other push stands; no force');
    eq(kvKeysOf(env, c).length, 4, 'submission kept');
    eq((await publish(env, clock, gh, id, c.body)).status, 200);
    eq(gh.text('README.md'), 'changed elsewhere', 'built on the new head');
    eq(gh.text('site/games.json'), c.expect.catalogAfter.join('\n'));
  });

  test('update: a game removed since is 404 unknown_game on updates; asNew publishes it as a new game', async () => {
    const { env, clock, gh } = setup(catalogText(gone.catalog));
    const id = await seed(env, gone);
    expectError(await publish(env, clock, gh, id, gone.body), 404, 'unknown_game', 'updates');
    const r = await publish(env, clock, gh, id, { asNew: true, addedAt: '2026-11-16' });
    eq(r.body, { published: true, slug: 'star-hopper', commit: gh.head, alreadyPublished: false, updated: false });
    const first = JSON.parse(gh.text('site/games.json')).games[0];
    eq([first.slug, first.addedAt, 'updatedAt' in first], ['star-hopper', '2026-11-16', false]);
    assert(gh.commits.get(gh.head).message.startsWith('Add Star Hopper by Ada'), 'an ordinary new game');
  });

  test('update: the body must fit the record (no slug or addedAt for an update, no updatedAt for a new game)', async () => {
    const c = good[0];
    const { env, clock, gh } = setup(catalogText(c.catalog));
    const id = await seed(env, c);
    for (const [body, field] of [[{ slug: 'old-game' }, 'slug'], [{ addedAt: '2026-11-16' }, 'addedAt'],
      [{ updatedAt: '2026-10-31' }, 'updatedAt'], [{ updatedAt: '2026-02-30' }, 'updatedAt'], [{ asNew: 'yes' }, 'asNew']]) {
      expectError(await publish(env, clock, gh, id, body), 400, 'invalid_field', field);
    }
    eq(kvKeysOf(env, c).length, 4);
    const fresh = CASES.cases.find((x) => x.expect);
    const other = setup(catalogText(fresh.catalog));
    await other.env.SUBMISSIONS.put(`rom:${fresh.record.id}`, romOf(fresh.rom));
    await other.env.SUBMISSIONS.put(`cover:${fresh.record.id}`, COVER);
    await other.env.SUBMISSIONS.put(`sub:${fresh.record.id}`, JSON.stringify(fresh.record));
    expectError(await publish(other.env, other.clock, other.gh, fresh.record.id, { updatedAt: '2026-11-16' }), 400, 'invalid_field', 'updatedAt');
    eq(gh.requests.filter((q) => q.method !== 'GET').length, 0, 'nothing written');
  });

  test('update: old files under other names in the game\'s folder go in the same commit', async () => {
    const c = good[0];
    const text = catalogText(c.catalog).replace('"cover": "games/old-game/cover.png"', '"cover": "games/old-game/art.png"');
    const { env, clock, gh } = setup(text, { coverName: 'art.png' });
    const r = await publish(env, clock, gh, await seed(env, c), c.body);
    eq(r.status, 200, JSON.stringify(r.body));
    const inFolder = [...gh.files().keys()].filter((p) => p.startsWith('site/games/old-game/')).sort();
    eq(inFolder, ['site/games/old-game/cover.png', 'site/games/old-game/old-game.gbc']);
    eq(JSON.parse(gh.text('site/games.json')).games.find((g) => g.slug === 'old-game').cover, 'games/old-game/cover.png');
  });

  test('update: GitHub failures are 502 publish_failed, worded for an update, never the token', async () => {
    const c = good[0];
    for (const step of ['GET /contents/site/games/old-game', 'POST /git/trees', 'PATCH /git/refs']) {
      const { env, clock, gh } = setup(catalogText(c.catalog));
      const before = gh.head;
      gh.intercept = (method, path) => (`${method} ${path}`.startsWith(step)
        ? new Response(JSON.stringify({ message: `nope ${GITHUB_TOKEN}` }), { status: 500 }) : undefined);
      let r;
      await withQuietConsole(async () => { r = await publish(env, clock, gh, await seed(env, c), c.body); });
      expectError(r, 502, 'publish_failed', null);
      assert(r.body.error.message.includes('Nothing was updated') && !r.body.error.message.includes(GITHUB_TOKEN), r.body.error.message);
      eq(gh.head, before, step + ': nothing committed');
      eq(kvKeysOf(env, c).length, 4);
    }
  });
}
