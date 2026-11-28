// Pure helpers: ROM header and PNG checks, ids, hashing, and the submission field rules.

export default function register({
  W, test, AssertionError, assert, eq, T0, makeRom, makePng, goodMeta,
}) {
  test('validateRomBytes accepts a CGB-only 32 KiB ROM', () => {
    const r = W.validateRomBytes(makeRom({ title: 'METEOR' }));
    eq(r, { ok: true, sizeBytes: 32768, cgb: 'only', headerTitle: 'METEOR' });
  });

  test('validateRomBytes accepts CGB-enhanced and every size 32 KiB..4 MiB', () => {
    for (let size = 32768; size <= 4194304; size *= 2) {
      const r = W.validateRomBytes(makeRom({ size, cgb: 0x80 }));
      assert(r.ok, `size ${size}: ${r.message}`);
      eq(r.cgb, 'enhanced');
    }
  });

  test('validateRomBytes rejects non-power-of-two, too small and too big sizes', () => {
    eq(W.validateRomBytes(new Uint8Array(40000)).rule, 'size');
    eq(W.validateRomBytes(makeRom({ size: 16384, sizeCode: 0 })).rule, 'size');
    eq(W.validateRomBytes(new Uint8Array(8388608)).rule, 'size');
    eq(W.validateRomBytes(new Uint8Array(0)).rule, 'size');
  });

  test('validateRomBytes rejects a size code that does not match the file size', () => {
    const r = W.validateRomBytes(makeRom({ size: 65536, sizeCode: 0 }));
    eq(r.rule, 'size_code');
    eq(W.validateRomBytes(makeRom({ sizeCode: 0x52 })).rule, 'size_code');
  });

  test('validateRomBytes rejects a wrong Nintendo logo', () => {
    const r = W.validateRomBytes(makeRom({ logo: false }));
    eq(r.ok, false); eq(r.rule, 'logo');
    assert(/logo/i.test(r.message));
  });

  test('validateRomBytes rejects a wrong header checksum', () => {
    const r = W.validateRomBytes(makeRom({ fixChecksum: false }));
    eq(r.rule, 'checksum');
    assert(/checksum/i.test(r.message));
  });

  test('validateRomBytes rejects a DMG-only CGB flag', () => {
    for (const flag of [0x00, 0x40, 0xFF]) {
      const r = W.validateRomBytes(makeRom({ cgb: flag }));
      eq(r.rule, 'cgb', `flag ${flag}`);
    }
  });

  test('romHeaderTitle matches gbrom.py (NUL stop, ? for non-printables, maker code split)', () => {
    const b = makeRom({ title: 'AB\u0001C' });
    eq(W.romHeaderTitle(b), 'AB?C');
    const full = makeRom({ title: 'FIFTEENCHARSXYZ' });
    eq(W.romHeaderTitle(full), 'FIFTEENCHARSXYZ');
    const maker = makeRom({ title: 'SHORT' });
    maker.set([0x41, 0x42, 0x43, 0x44], 0x134 + 11);
    eq(W.romHeaderTitle(maker), 'SHORT');
  });

  test('parsePngIhdr reads width/height and rejects non-PNGs', () => {
    eq(W.parsePngIhdr(makePng()), { width: 160, height: 144 });
    eq(W.parsePngIhdr(makePng({ width: 320, height: 288 })), { width: 320, height: 288 });
    eq(W.parsePngIhdr(makePng({ signature: false })), null);
    eq(W.parsePngIhdr(new Uint8Array(10)), null);
    const bad = makePng(); bad[12] = 0x58; // not IHDR
    eq(W.parsePngIhdr(bad), null);
  });

  test('validateCoverBytes: size limit 200 KB (204800), dims, PNG, empty', () => {
    assert(W.validateCoverBytes(makePng({ padTo: 204800 })).ok, 'exactly 204800 ok');
    assert(!W.validateCoverBytes(makePng({ padTo: 204801 })).ok, '204801 rejected');
    assert(!W.validateCoverBytes(makePng({ width: 161 })).ok, 'wrong width');
    assert(!W.validateCoverBytes(makePng({ height: 143 })).ok, 'wrong height');
    assert(!W.validateCoverBytes(makePng({ signature: false })).ok, 'not png');
    assert(!W.validateCoverBytes(new Uint8Array(0)).ok, 'empty');
  });

  test('generateId matches the admin id pattern and is base36 time + 8 hex', () => {
    const id = W.generateId(T0);
    assert(W.isValidId(id), id);
    eq(id.split('-')[0], T0.toString(36));
    assert(W.generateId(T0) !== W.generateId(T0), 'random part varies');
  });

  test('isValidId rejects bad ids', () => {
    for (const id of ['', 'abc-12345678', 'ABCDEF-12345678', 'abcdef-1234567', 'abcdef-1234567g', 'abcdef-123456789',
      '../etc-12345678', 'abcdefghijklm-12345678', 'abcdef_12345678', null, 42]) {
      assert(!W.isValidId(id), `should reject ${id}`);
    }
    assert(W.isValidId('mhxyz123-0a1b2c3d'));
  });

  test('constantTimeEqual', async () => {
    eq(await W.constantTimeEqual('abc', 'abc'), true);
    eq(await W.constantTimeEqual('abc', 'abd'), false);
    eq(await W.constantTimeEqual('abc', 'abcd'), false);
    eq(await W.constantTimeEqual('', ''), true);
    eq(await W.constantTimeEqual(undefined, 'x'), false);
  });

  test('sha256Hex of "abc"', async () => {
    eq(await W.sha256Hex('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  });

  test('utcDay uses UTC', () => {
    eq(W.utcDay(Date.UTC(2026, 10, 13, 23, 59, 59)), '2026-11-13');
    eq(W.utcDay(Date.UTC(2026, 10, 14, 0, 0, 0)), '2026-11-14');
  });

  // ---- validateMeta ----

  function metaFails(over, field, deleteKeys = []) {
    const m = goodMeta(over);
    for (const k of deleteKeys) delete m[k];
    try {
      W.validateMeta(m);
    } catch (err) {
      assert(err instanceof W.ApiError, 'ApiError expected, got ' + err);
      eq(err.status, 400); eq(err.code, 'invalid_field'); eq(err.field, field, JSON.stringify(over));
      return;
    }
    throw new AssertionError(`expected failure on ${field} for ${JSON.stringify(over)}`);
  }

  test('validateMeta accepts and normalises a good meta', () => {
    const out = W.validateMeta(goodMeta({
      title: '  Café Run  ', tags: ['Arcade', 'arcade', ' SHOOTER '], license: '   ', concept: '', sourceUrl: null,
      extra: 'ignored',
    }));
    eq(out.title, 'Café Run', 'NFC + trim');
    eq(out.tags, ['arcade', 'shooter'], 'lowercase + dedupe');
    assert(!('license' in out) && !('concept' in out) && !('sourceUrl' in out), 'empty optionals dropped');
    assert(!('extra' in out), 'unknown fields ignored');
    eq(out.verifiedOnChromatic, false);
    eq(out.flags, [], 'no review flags');
  });

  test('validateMeta rejects non-object meta', () => {
    for (const m of [null, [], 'x', 3, true]) {
      try { W.validateMeta(m); throw new Error('no throw'); } catch (err) { eq(err.field, 'meta'); }
    }
  });

  test('validateMeta: title rules', () => {
    metaFails({ title: '   ' }, 'title');
    metaFails({}, 'title', ['title']);
    metaFails({ title: 5 }, 'title');
    metaFails({ title: 'x'.repeat(61) }, 'title');
    metaFails({ title: 'a\nb' }, 'title');
    metaFails({ title: 'a\u0085b' }, 'title');
    W.validateMeta(goodMeta({ title: 'x'.repeat(60) }));
    W.validateMeta(goodMeta({ title: '😀'.repeat(30) })); // 60 UTF-16 units: allowed
    metaFails({ title: '😀'.repeat(31) }, 'title'); // 62 UTF-16 units: same limit as the page and tools
  });

  test('validateMeta: description rules (newline allowed, other controls not)', () => {
    metaFails({ description: '' }, 'description');
    metaFails({ description: 'x'.repeat(281) }, 'description');
    metaFails({ description: 'a\tb' }, 'description');
    metaFails({ description: 'a\r\nb' }, 'description');
    W.validateMeta(goodMeta({ description: 'x'.repeat(280) }));
    W.validateMeta(goodMeta({ description: 'line\nline' }));
  });

  test('validateMeta: creatorName and creatorUrl rules', () => {
    metaFails({ creatorName: '' }, 'creatorName');
    metaFails({ creatorName: 'x'.repeat(41) }, 'creatorName');
    metaFails({ creatorUrl: 'javascript:alert(1)' }, 'creatorUrl');
    metaFails({ creatorUrl: 'ftp://example.com' }, 'creatorUrl');
    metaFails({ creatorUrl: 'example.com' }, 'creatorUrl');
    metaFails({ creatorUrl: 'https://exa mple.com' }, 'creatorUrl');
    metaFails({ creatorUrl: 'https://user:pw@example.com' }, 'creatorUrl');
    metaFails({ creatorUrl: 'https://example.com/' + 'x'.repeat(181) }, 'creatorUrl');
    metaFails({ creatorUrl: 42 }, 'creatorUrl');
    metaFails({ creatorUrl: 'http://example.com' }, 'creatorUrl'); // https only since v3
    W.validateMeta(goodMeta({ creatorUrl: 'https://example.com' }));
  });

  test('validateMeta: tags rules', () => {
    metaFails({ tags: [] }, 'tags');
    metaFails({ tags: 'arcade' }, 'tags');
    metaFails({}, 'tags', ['tags']);
    metaFails({ tags: ['arcade', 'rpg', 'puzzle', 'other'] }, 'tags');
    metaFails({ tags: ['arcade', 'banana'] }, 'tags');
    metaFails({ tags: [1] }, 'tags');
    eq(W.validateMeta(goodMeta({ tags: ['rpg', 'RPG', 'puzzle', 'other'] })).tags, ['rpg', 'puzzle', 'other']);
  });

  test('validateMeta: sourceUrl, license, concept rules', () => {
    metaFails({ sourceUrl: 'data:text/html,hi' }, 'sourceUrl');
    metaFails({ license: 'x'.repeat(41) }, 'license');
    metaFails({ license: 'MIT\n' + 'x' }, 'license');
    metaFails({ concept: 'x'.repeat(601) }, 'concept');
    metaFails({ concept: 'a\u0000b' }, 'concept');
    W.validateMeta(goodMeta({ concept: 'x'.repeat(600), license: 'x'.repeat(40) }));
  });

  test('validateMeta: controls ("How to play") is one optional line of up to 160 characters', () => {
    eq(W.validateMeta(goodMeta({ controls: '  D-pad moves, A jumps.  ' })).controls, 'D-pad moves, A jumps.');
    eq(W.validateMeta(goodMeta({ controls: 'x'.repeat(160) })).controls.length, 160);
    for (const empty of ['', '   ', null, undefined]) assert(!('controls' in W.validateMeta(goodMeta({ controls: empty }))), String(empty));
    metaFails({ controls: 'x'.repeat(161) }, 'controls');
    metaFails({ controls: 'One line\nnot two' }, 'controls');
    metaFails({ controls: 'Tab\there' }, 'controls');
    metaFails({ controls: 7 }, 'controls');
    metaFails({ controls: 'zero\u200bwidth' }, 'controls');
    eq(Object.keys(W.validateMeta(goodMeta({ controls: 'A jumps.' }))).slice(0, 3), ['title', 'description', 'controls'], 'after the description');
  });

  test('validateMeta: updates is a well-formed URL name, checked first', () => {
    eq(W.validateMeta(goodMeta({ updates: 'old-game' })).updates, 'old-game');
    for (const empty of ['', null, undefined]) assert(!('updates' in W.validateMeta(goodMeta({ updates: empty }))), String(empty));
    for (const bad of ['Old Game', 'x'.repeat(49), ['old-game'], 5, true, 'a--b']) metaFails({ updates: bad }, 'updates');
    metaFails({ updates: 'Bad Shape', title: '' }, 'updates');
  });

  test('validateMeta: verifiedOnChromatic must be boolean', () => {
    metaFails({ verifiedOnChromatic: 'true' }, 'verifiedOnChromatic');
    metaFails({ verifiedOnChromatic: 1 }, 'verifiedOnChromatic');
    eq(W.validateMeta(goodMeta({ verifiedOnChromatic: true })).verifiedOnChromatic, true);
  });

  test('validateMeta: contactEmail rules', () => {
    metaFails({}, 'contactEmail', ['contactEmail']);
    metaFails({ contactEmail: 'nope' }, 'contactEmail');
    metaFails({ contactEmail: 'a@b' }, 'contactEmail');
    metaFails({ contactEmail: 'a b@c.d' }, 'contactEmail');
    metaFails({ contactEmail: 'a@' + 'b'.repeat(116) + '.io' }, 'contactEmail');
    eq(W.validateMeta(goodMeta({ contactEmail: '  x@y.z ' })).contactEmail, 'x@y.z');
  });

  test('validateMeta: confirmOriginal must be exactly true', () => {
    metaFails({ confirmOriginal: false }, 'confirmOriginal');
    metaFails({ confirmOriginal: 'true' }, 'confirmOriginal');
    metaFails({}, 'confirmOriginal', ['confirmOriginal']);
  });

  test('validateMeta: first failure in table order wins', () => {
    metaFails({ title: '', contactEmail: 'bad', tags: [] }, 'title');
    metaFails({ tags: [], contactEmail: 'bad' }, 'tags');
    metaFails({ sourceUrl: 'x', confirmOriginal: false }, 'sourceUrl');
  });

  test('discordMessage has no email and suppresses mentions', () => {
    const rec = W.buildRecord('abcdef-12345678', 'x', W.validateMeta(goodMeta({ title: '@everyone' })),
      { sizeBytes: 65536, sha256: 'a', cgb: 'only', headerTitle: 'T' }, { sizeBytes: 10 });
    const msg = W.discordMessage(rec);
    eq(msg.content, 'New Brew Retro submission: @everyone by Tester (64 KB), id abcdef-12345678');
    eq(msg.allowed_mentions, { parse: [] });
    assert(!JSON.stringify(msg).includes('tester@example.com'));
  });
}
