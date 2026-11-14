// ROM and cover checks for the upload page. Pure: no DOM, no network. site/_worker.js and
// tools/gbrom.py apply the same rules on the server and on the owner's machine; the limits come
// from contract.js. dev/romcheck-selftest.js checks this module against the seeded games.
import {
  MAX_COVER_BYTES, MAX_ROM_BYTES, MIN_ROM_BYTES, SCREEN_HEIGHT, SCREEN_WIDTH,
} from './contract.js';
import { formatBytes } from './format.js';

const HEADER_END = 0x150;

// Bytes 0x104-0x133 of every cartridge header (the boot logo). Taken from the seeded ROMs in
// site/games/, which all carry the same sequence.
export const NINTENDO_LOGO = hexBytes(
  'ceed6666cc0d000b03730083000c000d' +
  '0008111f8889000edccc6ee6ddddd999' +
  'bbbb67636e0eecccdddc999fbbb9333e',
);

// Cartridge types (header 0x147) with battery-backed save RAM, as in tools/gbrom.py.
const BATTERY_CART_TYPES = new Set([0x03, 0x06, 0x09, 0x0d, 0x0f, 0x10, 0x13, 0x1b, 0x1e, 0x22, 0xff]);

function hexBytes(hex) {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.substr(i * 2, 2), 16);
  return out;
}

const isPowerOfTwo = (n) => n > 0 && (n & (n - 1)) === 0;

/**
 * Size-only check, usable before reading a file.
 * @returns {{code: string, message: string} | null}
 */
export function checkRomSize(size) {
  if (size === 0) {
    return { code: 'empty', message: 'This file is empty.' };
  }
  if (size > MAX_ROM_BYTES) {
    return {
      code: 'too_large',
      message: `This file is ${formatBytes(size)}. Games can be at most 2 MB.`,
    };
  }
  if (size < MIN_ROM_BYTES) {
    return {
      code: 'too_small',
      message: `This file is only ${formatBytes(size)}. A Game Boy Color game is at least 32 KB, so this is not one, or it is incomplete.`,
    };
  }
  if (!isPowerOfTwo(size)) {
    return {
      code: 'bad_size',
      message: `This file is ${formatBytes(size)}, which is not a size a Game Boy cartridge can have (32 KB, 64 KB, 128 KB and so on up to 2 MB). It may be incomplete or have extra data on the end.`,
    };
  }
  return null;
}

/** The title in the header (0x134-0x142), up to the first NUL, printable ASCII only. */
function headerTitle(b) {
  let s = '';
  for (let i = 0x134; i < 0x143; i++) {
    const c = b[i];
    if (c === 0) break;
    if (c >= 0x20 && c < 0x7f) s += String.fromCharCode(c);
  }
  return s.trim();
}

/** The value header byte 0x14D must hold. */
export function headerChecksum(b) {
  let x = 0;
  for (let i = 0x134; i <= 0x14c; i++) x = (x - b[i] - 1) & 0xff;
  return x;
}

/**
 * Check a ROM image against the upload rules.
 * @param {Uint8Array} bytes
 * @returns {{ ok: boolean, errors: {code: string, message: string}[],
 *   info: { headerTitle: string, sizeBytes: number, cgb: 'only'|'enhanced'|null, hasBattery: boolean } }}
 */
export function checkRom(bytes) {
  const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const errors = [];
  const info = { headerTitle: '', sizeBytes: b.length, cgb: null, hasBattery: false };

  const sizeErr = checkRomSize(b.length);
  if (sizeErr) errors.push(sizeErr);
  if (b.length < HEADER_END) {
    if (!sizeErr) errors.push({ code: 'too_small', message: 'This file is too small to be a Game Boy Color game.' });
    return { ok: false, errors, info };
  }

  let logoOk = true;
  for (let i = 0; i < NINTENDO_LOGO.length; i++) {
    if (b[0x104 + i] !== NINTENDO_LOGO[i]) { logoOk = false; break; }
  }
  if (!logoOk) {
    // Nothing else in the header means anything if this is wrong.
    errors.push({
      code: 'bad_logo',
      message: 'This does not look like a Game Boy game. Its header is missing the startup logo data every cartridge has. Check that you picked the .gbc file your tools built.',
    });
    return { ok: false, errors, info };
  }

  info.headerTitle = headerTitle(b);
  info.hasBattery = BATTERY_CART_TYPES.has(b[0x147]);

  const flag = b[0x143];
  if (flag === 0xc0) info.cgb = 'only';
  else if (flag === 0x80) info.cgb = 'enhanced';

  if (headerChecksum(b) !== b[0x14d]) {
    errors.push({
      code: 'bad_header_checksum',
      message: 'The game’s header is damaged: its checksum does not match. The file may be corrupted, or the tool that built it did not finish the header. Rebuild it and try again.',
    });
  }

  if (!info.cgb) {
    errors.push({
      code: 'not_color',
      message: 'This looks like an original Game Boy game, not a Game Boy Color one. Chromatic Hub only takes games that are marked as Game Boy Color games.',
    });
  }

  if (!sizeErr) {
    // Header 0x148 is the ROM size code: 32 KiB << code, for codes 0-8.
    const code = b[0x148];
    const expected = code <= 8 ? MIN_ROM_BYTES << code : -1;
    if (expected !== b.length) {
      errors.push({
        code: 'size_mismatch',
        message: expected > 0
          ? `The game’s header says it is ${formatBytes(expected)}, but the file is ${formatBytes(b.length)}. The file may be incomplete or padded.`
          : 'The game’s header has an unknown size code. The file may be corrupted.',
      });
    }
  }

  return { ok: errors.length === 0, errors, info };
}

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

/**
 * Check a cover image: a PNG of exactly the screen size (read from IHDR), small enough.
 * @param {Uint8Array} bytes
 * @returns {{ ok: boolean, errors: {code: string, message: string}[] }}
 */
export function checkCoverPng(bytes) {
  const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const errors = [];
  const isPng = b.length >= 33 && PNG_SIGNATURE.every((v, i) => b[i] === v)
    && String.fromCharCode(b[12], b[13], b[14], b[15]) === 'IHDR';
  if (!isPng) {
    errors.push({ code: 'not_png', message: 'The cover is not a PNG image.' });
    return { ok: false, errors };
  }
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const width = dv.getUint32(16);
  const height = dv.getUint32(20);
  if (width !== SCREEN_WIDTH || height !== SCREEN_HEIGHT) {
    errors.push({
      code: 'bad_dimensions',
      message: `The cover must be exactly 160×144 pixels, the size of the game screen. This one is ${width}×${height}.`,
    });
  }
  if (b.length > MAX_COVER_BYTES) {
    errors.push({ code: 'too_large', message: `The cover is ${formatBytes(b.length)}. It can be at most 200 KB.` });
  }
  return { ok: errors.length === 0, errors };
}
