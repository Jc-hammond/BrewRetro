// Self-check for romcheck.js, against every seeded ROM and cover in games.json and a set of
// broken ROMs built from a seeded one. Not loaded by any page; run it from the browser console
// on any page of a local server:
//   const m = await import('./assets/js/dev/romcheck-selftest.js'); await m.selfTest();
// Resolves to { passed, failures }.
import { checkCoverPng, checkRom, headerChecksum, NINTENDO_LOGO } from '../romcheck.js';

const base = new URL('../../../', import.meta.url);

async function sha256Hex(bytes) {
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), (x) => x.toString(16).padStart(2, '0')).join('');
}

async function bytesOf(path) {
  const res = await fetch(new URL(path, base));
  if (!res.ok) throw new Error(`${path}: HTTP ${res.status}`);
  return new Uint8Array(await res.arrayBuffer());
}

export async function selfTest() {
  const failures = [];
  let passed = 0;
  const expect = (cond, what) => { if (cond) passed++; else failures.push(what); };

  const catalog = await (await fetch(new URL('games.json', base))).json();
  let sample = null;
  for (const g of catalog.games) {
    const rom = await bytesOf(g.rom.path);
    const r = checkRom(rom);
    expect(r.ok, `${g.slug}: seeded ROM rejected: ${r.errors.map((e) => e.code).join(', ')}`);
    expect(r.info.cgb === g.rom.cgb, `${g.slug}: cgb ${r.info.cgb} != ${g.rom.cgb}`);
    expect(r.info.sizeBytes === g.rom.sizeBytes, `${g.slug}: size`);
    expect(rom.slice(0x104, 0x134).every((v, i) => v === NINTENDO_LOGO[i]), `${g.slug}: logo bytes differ from constant`);
    expect(await sha256Hex(rom) === g.rom.sha256, `${g.slug}: sha256`);
    const cover = checkCoverPng(await bytesOf(g.cover));
    expect(cover.ok, `${g.slug}: seeded cover rejected: ${cover.errors.map((e) => e.code).join(', ')}`);
    if (!sample && rom.length === 32768) sample = rom;
  }

  const codes = (b) => checkRom(b).errors.map((e) => e.code);
  const fixSum = (b) => { b[0x14d] = headerChecksum(b); return b; };

  expect(codes(new TextEncoder().encode('hello, not a rom')).includes('too_small'), 'text file');
  expect(codes(new Uint8Array(32768)).includes('bad_logo'), 'zeroed 32 KB file');
  expect(codes(sample.slice(0, 20000)).includes('too_small'), 'truncated to 20000');
  const odd = new Uint8Array(40000); odd.set(sample);
  expect(codes(odd).join() === 'bad_size', '40000-byte file');
  expect(codes(sample.slice(0, 0x100)).join() === 'too_small', 'cut inside the header');
  const badSum = sample.slice(); badSum[0x14d] ^= 0xff;
  expect(codes(badSum).join() === 'bad_header_checksum', 'corrupted checksum');
  const dmg = sample.slice(); dmg[0x143] = 0x00; fixSum(dmg);
  expect(codes(dmg).join() === 'not_color', 'non-color ROM');
  const big = new Uint8Array(4 * 1024 * 1024 + 1); big.set(sample);
  big[0x148] = 7; // 32 KiB << 7 = 4 MiB
  fixSum(big);
  expect(checkRom(big.subarray(0, -1)).ok, '4 MiB at the upload limit');
  expect(codes(big).includes('too_large'), 'one byte over 4 MiB');
  const padded = new Uint8Array(65536); padded.set(sample);
  expect(codes(padded).join() === 'size_mismatch', 'padded to 64 KB');
  expect(!checkCoverPng(new Uint8Array(10)).ok, 'cover: not png');

  return { passed, failures };
}
