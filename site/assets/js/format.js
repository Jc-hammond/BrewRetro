// How numbers, sizes, dates and labels are written on the pages.
import { DATE_RE } from './contract.js';

/** A whole number of plays or likes: anything that isn't a positive finite number counts as 0. */
export const toCount = (v) => (Number.isFinite(v) && v > 0 ? Math.floor(v) : 0);

/** Compact counts: 999, 1.2K, 34K, 1.2M. */
export function formatCount(n) {
  const v = toCount(n);
  if (v < 1000) return String(v);
  const short = (x, unit) => {
    const digits = x < 10 ? (Math.round(x * 10) / 10).toFixed(1).replace(/\.0$/, '') : String(Math.round(x));
    return `${digits}${unit}`;
  };
  // From 999,500 up, "K" would round to 1000K.
  if (v < 999500) return short(v / 1000, 'K');
  return short(v / 1e6, 'M');
}

/** Catalog ROM size in the visitor's number format: "32 KB", "1.5 MB", "512 bytes". */
export function formatSizeShort(bytes) {
  if (!bytes) return 'Unknown';
  const fmt = new Intl.NumberFormat();
  if (bytes < 1024) return `${fmt.format(bytes)} bytes`;
  const kb = bytes / 1024;
  return kb < 1024
    ? `${fmt.format(Math.round(kb * 10) / 10)} KB`
    : `${fmt.format(Math.round((kb / 1024) * 10) / 10)} MB`;
}

/** formatSizeShort plus the exact byte count: "32 KB (32,768 bytes)". */
export function formatSize(bytes) {
  if (!bytes || bytes < 1024) return formatSizeShort(bytes);
  return `${formatSizeShort(bytes)} (${new Intl.NumberFormat().format(bytes)} bytes)`;
}

/** Sizes in upload messages, locale-independent: 32768 -> "32 KB", 1536 -> "1.5 KB". */
export function formatBytes(n) {
  if (n >= 1024 * 1024) return `${+(n / (1024 * 1024)).toFixed(1)} MB`;
  if (n >= 1024) return `${+(n / 1024).toFixed(1)} KB`;
  return `${n} bytes`;
}

/** "2026-11-13" -> "November 13, 2026" in the visitor's locale. */
export function formatDate(ymd) {
  if (!DATE_RE.test(ymd || '')) return 'Unknown';
  const [y, m, d] = ymd.split('-').map(Number);
  const date = new Date(Date.UTC(y, m - 1, d));
  if (Number.isNaN(date.getTime())) return ymd;
  return date.toLocaleDateString(undefined, { year: 'numeric', month: 'long', day: 'numeric', timeZone: 'UTC' });
}

/** The catalog's `rom.cgb` value in words. */
export function colourSupport(cgb) {
  if (cgb === 'only') return 'Game Boy Color only';
  if (cgb === 'enhanced') return 'Colour-enhanced (also runs on original Game Boy)';
  return 'Unknown';
}

export function tagLabel(tag) {
  if (tag === 'rpg') return 'RPG';
  return tag.charAt(0).toUpperCase() + tag.slice(1);
}

/**
 * The product code printed up the side of a cartridge label, made from the game's title or URL
 * name: "Fathom Run" -> "CGB-FTHM". The first letter, then consonants, four letters in all.
 */
export function cartCode(text) {
  const letters = String(text || '').toUpperCase().replace(/[^A-Z]/g, '');
  const code = (letters.charAt(0) + letters.slice(1).replace(/[AEIOU]/g, '') + letters.slice(1)).slice(0, 4);
  return `CGB-${code.padEnd(4, 'X')}`;
}
