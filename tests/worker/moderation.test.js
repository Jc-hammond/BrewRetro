// Moderation: the matcher, the real word lists, the text rules and flags on POST /api/submissions,
// and the ROM ban list with its admin routes. The matcher is exercised with the innocent
// placeholder lists in tests/moderation-cases.json (shared with tests/test_moderation.py), so no
// offensive word appears in any test.

const CASES = await (await fetch(new URL(`../moderation-cases.json?v=${Date.now()}`, import.meta.url))).json();

export default function register({
  W, test, assert, eq, makeCatalog, makeEnv, makeRom, makePng, goodMeta, submitRequest, adminRequest,
  call, expectError, submitOk,
}) {
  const LISTS = CASES.lists;
  const WORDS = W.buildWordFilter(LISTS);
  const REAL = { blocked: W.BLOCKED_TERMS, flagged: W.FLAGGED_TERMS, commercial: W.COMMERCIAL_TERMS };
  const REAL_WORDS = W.buildWordFilter({ ...REAL, allowed: W.ALLOWED_SPELLINGS });
  const cp = (...points) => String.fromCodePoint(...points);
  const ZWJ = cp(0x200D);

  // ---- the matcher, against the shared cases ----

  test('parity cases: moderationTokens', () => {
    for (const c of CASES.tokens) eq(W.moderationTokens(c.text), c.tokens, JSON.stringify(c.text));
  });

  test('parity cases: blocked / flagged / commercial matching (whole tokens, suffixes, look-alikes, spacing, allowed spellings)', () => {
    for (const c of CASES.match) {
      const tokens = W.moderationTokens(c.text, WORDS.allowed);
      eq({ blocked: WORDS.blocked.find(tokens), flagged: WORDS.flagged.find(tokens), commercial: WORDS.commercial.find(tokens) },
        { blocked: c.blocked, flagged: c.flagged, commercial: c.commercial }, c.text);
    }
  });

  test('parity cases: hidden characters (rule 1a)', () => {
    for (const c of CASES.hidden) eq(W.hasHiddenChars(c.text), c.hidden, JSON.stringify(c.text));
  });

  test('parity cases: contact details and link notes', () => {
    for (const c of CASES.contact) eq(W.contactNote(c.text), c.note && CASES.notes[c.note], c.text);
    for (const c of CASES.links) eq(W.linkNote(c.url), c.note && CASES.notes[c.note], c.url);
  });

  test('collapseRepeats and createMatcher edge cases', () => {
    eq(W.collapseRepeats('aabbbcda'), 'abcda');
    eq(W.collapseRepeats(''), '');
    const m = W.createMatcher(['', '  ', 'kiwi bird']);
    eq(m.find(['kiwi']), null, 'a multi-word term at the very end does not run past the tokens');
    eq(m.find([]), null);
    eq(m.find(['kiwi', 'bird']), 'kiwi bird');
    eq(W.createMatcher(['A Pple']).find(['apple']), null, 'terms are tokenised like text: "a pple" is one joined token');
  });

  // ---- the real lists ----

  test('real word lists: load, non-empty, sized, lowercase, de-duplicated, in normal form, disjoint', () => {
    for (const [name, list] of Object.entries(REAL)) {
      assert(Array.isArray(list) && list.length > 0, name + ' non-empty');
      eq(new Set(list).size, list.length, name + ' de-duplicated');
      for (const t of list) {
        assert(typeof t === 'string' && t === t.toLowerCase(), `${name}: lowercase ${t}`);
        eq(W.moderationTokens(t).join(' '), t, `${name}: stored in normal form`);
      }
    }
    assert(REAL.commercial.length >= 40 && REAL.commercial.length <= 60, 'commercial list has 40-60 names');
    const blocked = new Set(REAL.blocked);
    for (const t of REAL.flagged) assert(!blocked.has(t), 'a term is in one tier only: ' + t);
  });

  test('real word lists: each allowed spelling is a plain word that would otherwise be blocked or flagged', () => {
    assert(W.ALLOWED_SPELLINGS.length > 0);
    for (const word of W.ALLOWED_SPELLINGS) {
      eq(W.moderationTokens(word, REAL_WORDS.allowed), [''], `${word}: allowed when written plainly`);
      const tokens = W.moderationTokens(word);
      assert(REAL_WORDS.blocked.find(tokens) !== null || REAL_WORDS.flagged.find(tokens) !== null, `${word}: needs the exception`);
      const title = word[0].toUpperCase() + word.slice(1);
      eq(W.validateMeta(goodMeta({ title: `${title} River Run`, description: `Paddle down the ${title}.` })).flags, [], word);
    }
  });

  test('real word lists: 50 ordinary titles and descriptions raise no block and no flag', () => {
    assert(CASES.innocent.length >= 30);
    for (const text of CASES.innocent) {
      const tokens = W.moderationTokens(text, REAL_WORDS.allowed);
      for (const tier of ['blocked', 'flagged', 'commercial']) eq(REAL_WORDS[tier].find(tokens), null, `${tier}: ${text}`);
      const out = W.validateMeta(goodMeta({ title: text.slice(0, 60), description: text, concept: text }));
      eq(out.flags, [], 'no flags through validateMeta: ' + text);
    }
  });

  // ---- POST /api/submissions: the text rules ----

  const FIELDS = [
    ['title', 'title', 'Title'], ['description', 'description', 'Description'], ['controls', 'how-to-play line', 'How to play'],
    ['creatorName', 'creator name', 'Creator name'],
    ['license', 'license', 'License'], ['concept', 'concept', 'Concept'],
  ];

  test('1c: a blocked term in any text field -> 400 content_rejected naming the field, text never echoed', async () => {
    const { env, clock } = makeEnv();
    for (const [field, label] of FIELDS) {
      for (const bad of ['Big GR4PE time', 'Kiwi  B I R D S']) {
        const r = await call(await submitRequest({ meta: goodMeta({ [field]: bad }) }), env, { clock, wordLists: LISTS });
        expectError(r, 400, 'content_rejected', field);
        eq(r.body.error.message, `Please choose different wording for the ${label}.`);
        const text = JSON.stringify(r.body).toLowerCase();
        assert(!text.includes('grape') && !text.includes('gr4pe') && !text.includes('kiwi'), 'never echoes the text: ' + text);
      }
    }
    eq(env.SUBMISSIONS.map.size, 0, 'nothing stored, nothing counted');
  });

  test('1c: a blocked ROM header title -> content_rejected, field rom, fixed message', async () => {
    const { env, clock } = makeEnv();
    const r = await call(await submitRequest({ rom: makeRom({ title: 'GRAPE QUEST' }) }), env, { clock, wordLists: LISTS });
    expectError(r, 400, 'content_rejected', 'rom');
    eq(r.body.error.message, "This ROM's built-in title contains language we can't list.");
    assert(!JSON.stringify(r.body).toLowerCase().includes('grape'));
    eq(env.SUBMISSIONS.map.size, 0);
  });

  test('1c check order: meta before ROM, ROM header title before the cover', async () => {
    const { env, clock } = makeEnv();
    expectError(await call(await submitRequest({ meta: goodMeta({ title: 'grape' }), rom: new Uint8Array(5) }), env, { clock, wordLists: LISTS }),
      400, 'content_rejected', 'title');
    expectError(await call(await submitRequest({ meta: goodMeta({ concept: 'plum', description: 'x'.repeat(281) }) }), env, { clock, wordLists: LISTS }),
      400, 'invalid_field', 'description', 'field order: an earlier field fails first');
    expectError(await call(await submitRequest({ rom: makeRom({ title: 'GRAPE' }), cover: makePng({ width: 1 }) }), env, { clock, wordLists: LISTS }),
      400, 'content_rejected', 'rom');
    expectError(await call(await submitRequest({ rom: makeRom({ logo: false, title: 'GRAPE' }) }), env, { clock, wordLists: LISTS }),
      400, 'invalid_rom', 'rom');
  });

  test('the real lists apply by default; the placeholder lists only when injected', async () => {
    const { env, clock } = makeEnv();
    const r = await submitOk(env, clock, { meta: goodMeta({ title: 'Grape Escape' }) }); // innocent for the real lists
    eq(JSON.parse(await env.SUBMISSIONS.get(`sub:${r.body.id}`)).title, 'Grape Escape');
  });

  test('1a: hidden or deceptive characters in each text field -> invalid_field with the field', async () => {
    const { env, clock } = makeEnv();
    const bad = [`zero${cp(0x200B)}width`, `${cp(0x202E)}evil`, `a${ZWJ}b`, `pu${cp(0xE000)}a`, `q${cp(0x0300, 0x0301, 0x0302)}`];
    for (const [field, , Label] of FIELDS) {
      for (const value of bad) {
        const r = await call(await submitRequest({ meta: goodMeta({ [field]: value }) }), env, { clock });
        expectError(r, 400, 'invalid_field', field);
        eq(r.body.error.message, `${Label} contains invisible or unusual characters. Please retype it.`);
      }
    }
    eq(env.SUBMISSIONS.map.size, 0);
  });

  test('1a: emoji ZWJ sequences, accents and NFC-composable marks are fine', async () => {
    const { env, clock } = makeEnv();
    const family = cp(0x1F468) + ZWJ + cp(0x1F469) + ZWJ + cp(0x1F467);
    const meta = goodMeta({
      title: `Family ${family} Picnic`,
      description: `Caf${cp(0x00E9)} na${cp(0x00EF)}ve and a${cp(0x0300, 0x0301, 0x0302)}`, // NFC: a-grave plus two marks
      creatorName: `Zo${cp(0x00EB)} ${cp(0x1F44D, 0x1F3FD)}`,
    });
    const r = await submitOk(env, clock, { meta });
    const rec = JSON.parse(await env.SUBMISSIONS.get(`sub:${r.body.id}`));
    eq(rec.title, `Family ${family} Picnic`);
    eq(rec.description, `Caf${cp(0x00E9)} na${cp(0x00EF)}ve and ${cp(0x00E0, 0x0301, 0x0302)}`, 'NFC applied before the rule');
  });

  test('1b: creator and source links must be https', async () => {
    const { env, clock } = makeEnv();
    for (const [field, Label] of [['creatorUrl', 'Creator link'], ['sourceUrl', 'Source link']]) {
      for (const url of ['http://example.com', 'ftp://example.com', 'example.com', 'https://', 'javascript:alert(1)']) {
        const r = await call(await submitRequest({ meta: goodMeta({ [field]: url }) }), env, { clock });
        expectError(r, 400, 'invalid_field', field);
        eq(r.body.error.message, `${Label} must be an https:// link.`);
      }
      const r = await call(await submitRequest({ meta: goodMeta({ [field]: 'https://u:p@example.com' }) }), env, { clock });
      expectError(r, 400, 'invalid_field', field);
    }
    eq(env.SUBMISSIONS.map.size, 0);
  });

  // ---- flags ----

  test('1d: every flag type is stored on the record in field order; metadata and the admin list count them', async () => {
    const { env, clock } = makeEnv();
    const meta = goodMeta({
      title: 'Zorbo Turnip Kart',
      description: 'Mail ada@example.com for radish tips.',
      controls: 'A is radish, B asks ada@example.com.',
      creatorName: 'Turnip Fan',
      creatorUrl: 'https://192.168.1.20/me',
      sourceUrl: 'https://bit.ly/src',
      license: 'Radish License',
      concept: 'Call +44 20 7946 0958 any time.',
    });
    const r = await submitOk(env, clock, { meta, rom: makeRom({ title: 'MEGA QUEST' }) }, { wordLists: LISTS });
    const { value, metadata } = await env.SUBMISSIONS.getWithMetadata(`sub:${r.body.id}`, 'json');
    const N = CASES.notes;
    eq(value.flags, [
      { type: 'language', field: 'title', note: 'Contains crude language ("turnip").' },
      { type: 'commercial_title', field: 'title', note: 'Looks like the name of a commercial game or publisher ("zorbo").' },
      { type: 'language', field: 'description', note: 'Contains crude language ("radish").' },
      { type: 'contact_info', field: 'description', note: N.email },
      { type: 'language', field: 'controls', note: 'Contains crude language ("radish").' },
      { type: 'contact_info', field: 'controls', note: N.email },
      { type: 'language', field: 'creatorName', note: 'Contains crude language ("turnip").' },
      { type: 'link', field: 'creatorUrl', note: N.ip },
      { type: 'link', field: 'sourceUrl', note: N.shortener },
      { type: 'language', field: 'license', note: 'Contains crude language ("radish").' },
      { type: 'contact_info', field: 'concept', note: N.phone },
      { type: 'commercial_title', field: 'rom', note: 'Looks like the name of a commercial game or publisher ("mega quest").' },
    ]);
    eq(Object.keys(value).slice(-2), ['cover', 'flags'], 'flags come last');
    eq(metadata.flags, 12);
    const list = await call(adminRequest('/api/admin/submissions'), env);
    eq(list.body.submissions[0].flags, 12);
  });

  test('1d: commercial names only flag the title and the ROM title; language flags the ROM title', async () => {
    const { env, clock } = makeEnv();
    const r = await submitOk(env, clock, {
      meta: goodMeta({ description: 'Not a Zorbo game.', concept: 'Mega Quest fans welcome.' }), rom: makeRom({ title: 'TURNIPS' }),
    }, { wordLists: LISTS });
    const rec = JSON.parse(await env.SUBMISSIONS.get(`sub:${r.body.id}`));
    eq(rec.flags, [{ type: 'language', field: 'rom', note: 'Contains crude language ("turnip").' }]);
  });

  test('1d: no flags -> no flags key on the record, metadata flags 0', async () => {
    const { env, clock } = makeEnv();
    const r = await submitOk(env, clock, {}, { wordLists: LISTS });
    const { value, metadata } = await env.SUBMISSIONS.getWithMetadata(`sub:${r.body.id}`, 'json');
    assert(!('flags' in value), 'omitted when empty');
    eq(metadata.flags, 0);
  });

  test('1d: the list metadata stays under 1024 bytes at the field limits', async () => {
    const { env, clock } = makeEnv(); // FakeKV throws on metadata over 1024 bytes
    const meta = goodMeta({ title: cp(0x1F600).repeat(30), creatorName: '"\\'.repeat(20) });
    const r = await submitOk(env, clock, { meta });
    const { metadata } = await env.SUBMISSIONS.getWithMetadata(`sub:${r.body.id}`);
    assert(new TextEncoder().encode(JSON.stringify(metadata)).length < 1024);
  });

  // ---- bans ----

  async function ban(env, sha, reason) {
    const json = reason === undefined ? { sha256: sha } : { sha256: sha, reason };
    return call(adminRequest('/api/admin/bans', { method: 'POST', json }), env);
  }

  test('bans: a banned ROM -> 403 rom_banned, field rom, fixed message; not counted', async () => {
    const { env, clock } = makeEnv();
    const rom = makeRom({ seed: 8100 });
    eq((await ban(env, await W.sha256Hex(rom), 'Not the uploader\'s game')).body, { banned: true });
    const r = await call(await submitRequest({ rom }), env, { clock });
    expectError(r, 403, 'rom_banned', 'rom');
    eq(r.body.error.message, "This ROM was removed from the library and can't be submitted again.");
    eq(env.SUBMISSIONS.keysWith('sub:').length, 0);
    eq(env.SUBMISSIONS.keysWith('rl:').length, 0, 'not counted');
  });

  test('bans: checked after ROM validation and the header title, before the cover and duplicates (banned beats duplicate)', async () => {
    const rom = makeRom({ seed: 8200 });
    const sha = await W.sha256Hex(rom);
    const { env, clock } = makeEnv({ catalog: makeCatalog([sha]) });
    await ban(env, sha);
    expectError(await call(await submitRequest({ rom, cover: makePng({ width: 2 }) }), env, { clock }), 403, 'rom_banned', 'rom');
    expectError(await call(await submitRequest({ rom }), env, { clock }), 403, 'rom_banned', 'rom'); // also in the catalog
    eq(env.ASSETS.requests.length, 0, 'catalog not even read');
    const pending = makeEnv();
    const r = await submitOk(pending.env, pending.clock, { rom: makeRom({ seed: 8300 }) });
    const sha2 = JSON.parse(await pending.env.SUBMISSIONS.get(`sub:${r.body.id}`)).rom.sha256;
    await ban(pending.env, sha2);
    expectError(await call(await submitRequest({ rom: makeRom({ seed: 8300 }), ip: '198.51.100.2' }), pending.env, { clock: pending.clock }),
      403, 'rom_banned', 'rom'); // also pending
    const bad = makeRom({ seed: 8200, fixChecksum: false });
    expectError(await call(await submitRequest({ rom: bad }), env, { clock }), 400, 'invalid_rom', 'rom');
    const grape = makeRom({ seed: 8201, title: 'GRAPE' });
    await ban(env, await W.sha256Hex(grape));
    expectError(await call(await submitRequest({ rom: grape }), env, { clock, wordLists: LISTS }), 400, 'content_rejected', 'rom');
  });

  test('admin bans: add, list (oldest first, reason null when absent), re-ban overwrites, lift, 404 when absent', async () => {
    const { env, clock } = makeEnv();
    const a = 'a'.repeat(64);
    const b = 'B'.repeat(64);
    let r = await call(adminRequest('/api/admin/bans', { method: 'POST', json: { sha256: a, reason: '  Stolen art  ' } }), env, { clock });
    eq(r.status, 200);
    eq(r.body, { banned: true });
    clock.t += 1000;
    r = await call(adminRequest('/api/admin/bans', { method: 'POST', json: { sha256: b } }), env, { clock });
    eq(r.status, 200);
    const { value, metadata } = await env.SUBMISSIONS.getWithMetadata(`ban:${a}`, 'json');
    eq(value, { at: '2026-11-13T22:10:00.000Z', reason: 'Stolen art' });
    eq(metadata, value, 'value and metadata agree');
    env.SUBMISSIONS.calls.length = 0;
    r = await call(adminRequest('/api/admin/bans'), env);
    eq(r.body, { bans: [
      { sha256: a, at: '2026-11-13T22:10:00.000Z', reason: 'Stolen art' },
      { sha256: 'b'.repeat(64), at: '2026-11-13T22:10:01.000Z', reason: null },
    ] }, 'uppercase sha stored lowercase');
    eq(env.SUBMISSIONS.calls.filter((c) => c[0] === 'get').length, 0, 'list uses metadata only');
    r = await call(adminRequest(`/api/admin/bans/${a}`, { method: 'DELETE' }), env);
    eq(r.body, { deleted: true });
    eq(await env.SUBMISSIONS.get(`ban:${a}`), null);
    expectError(await call(adminRequest(`/api/admin/bans/${a}`, { method: 'DELETE' }), env), 404, 'not_found');
  });

  test('admin bans: body validation', async () => {
    const { env } = makeEnv();
    const post = (json) => call(adminRequest('/api/admin/bans', { method: 'POST', json }), env);
    for (const sha256 of [undefined, '', 'a'.repeat(63), 'g'.repeat(64), 5, null]) {
      expectError(await post(sha256 === undefined ? {} : { sha256 }), 400, 'invalid_field', 'sha256');
    }
    expectError(await post({ sha256: 'a'.repeat(64), reason: 'x'.repeat(201) }), 400, 'invalid_field', 'reason');
    expectError(await post({ sha256: 'a'.repeat(64), reason: 'a\nb' }), 400, 'invalid_field', 'reason');
    expectError(await post({ sha256: 'a'.repeat(64), extra: 1 }), 400, 'invalid_field', 'extra');
    expectError(await post('[1]'), 400, 'invalid_field', null);
    expectError(await post('{nope'), 400, 'invalid_field', null);
    expectError(await post(JSON.stringify({ sha256: 'a'.repeat(64), reason: 'x'.repeat(1000) })), 413, 'too_large', null);
    eq(env.SUBMISSIONS.keysWith('ban:').length, 0);
  });

  test('admin bans: auth on every route, bad sha path -> 404 before KV, methods, extra segments', async () => {
    const paths = [['GET', '/api/admin/bans'], ['POST', '/api/admin/bans'], ['DELETE', `/api/admin/bans/${'a'.repeat(64)}`]];
    const { env } = makeEnv();
    for (const [method, path] of paths) {
      expectError(await call(adminRequest(path, { method, token: 'wrong-token-wrong-token' }), env), 401, 'unauthorized', null);
      expectError(await call(adminRequest(path, { method, token: null }), env), 401, 'unauthorized', null);
    }
    eq(env.SUBMISSIONS.calls.length, 0, 'no KV access without the token');
    const off = makeEnv();
    delete off.env.ADMIN_TOKEN;
    for (const [method, path] of paths) expectError(await call(adminRequest(path, { method }), off.env), 503, 'admin_disabled', null);
    for (const sha of ['A'.repeat(64), 'a'.repeat(63), 'zz']) {
      expectError(await call(adminRequest(`/api/admin/bans/${sha}`, { method: 'DELETE' }), env), 404, 'not_found');
    }
    eq(env.SUBMISSIONS.calls.length, 0, 'bad sha never reaches KV');
    let r = await call(adminRequest('/api/admin/bans', { method: 'DELETE' }), env);
    expectError(r, 405, 'method_not_allowed'); eq(r.res.headers.get('Allow'), 'GET, POST');
    r = await call(adminRequest(`/api/admin/bans/${'a'.repeat(64)}`), env);
    expectError(r, 405, 'method_not_allowed'); eq(r.res.headers.get('Allow'), 'DELETE');
    expectError(await call(adminRequest(`/api/admin/bans/${'a'.repeat(64)}/x`), env), 404, 'not_found');
    expectError(await call(adminRequest('/api/admin/bans/'), env), 404, 'not_found');
    delete env.SUBMISSIONS;
    expectError(await call(adminRequest('/api/admin/bans'), env), 503, 'storage_unavailable');
  });
}
