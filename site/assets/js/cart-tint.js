// The colour of a cartridge's plastic, taken from its cover art: the cover's strongest hue, at a
// fixed plastic-like brightness so every shell holds the label and the ridges. A cover that is
// mostly black or white (a few sprites on a dark screen) gets one of the handheld colours
// instead, always the same one for the same game, so a shelf of dark covers is not all one
// colour. About one game in four, picked by slug, comes in the original solid grey instead.
// site.css draws the rest from --shell on .cart[data-tint].
import { SHELLS } from './contract.js';

const MAX_SIDE = 320; // covers are 160x144 pixel art, read whole: scaling it down drops thin lines
const HUES = 12; // hue buckets of 30 degrees
const MIN_SHARE = 0.15; // of the pixels must be colourful for the cover to choose the shell
// Midnight is left out: a near-black shell disappears on the dark page.
const FALLBACKS = SHELLS.filter((s) => s.id !== 'midnight');

// Bright, candy-coloured plastic, like the clear coloured carts.
const SATURATION = 80;

/**
 * Greens and teals read brighter than blues at the same lightness, so they sit lower; oranges
 * and yellows sit higher, or they go brown and olive.
 */
function shellLightness(hue) {
  if (hue >= 20 && hue < 70) return 52;
  if (hue >= 70 && hue <= 190) return 42;
  return 55;
}

/** r, g, b in 0..255 to [hue 0..360, saturation 0..1, lightness 0..1]. */
function hsl(r, g, b) {
  r /= 255; g /= 255; b /= 255;
  const max = Math.max(r, g, b), min = Math.min(r, g, b), d = max - min, l = (max + min) / 2;
  if (!d) return [0, 0, l];
  let h = max === r ? (g - b) / d + (g < b ? 6 : 0) : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return [h * 60, d / (1 - Math.abs(2 * l - 1)), l];
}

/** The shell colour for RGBA pixel data, or '' when the picture has too little colour. */
export function shellFromPixels(data) {
  const weight = new Array(HUES).fill(0), x = new Array(HUES).fill(0), y = new Array(HUES).fill(0);
  let colourful = 0;
  const total = data.length / 4;
  for (let i = 0; i < data.length; i += 4) {
    if (data[i + 3] < 128) continue;
    const [h, s, l] = hsl(data[i], data[i + 1], data[i + 2]);
    if (s < 0.3 || l < 0.16 || l > 0.9) continue;
    colourful++;
    const bucket = Math.floor(h / (360 / HUES)) % HUES, rad = h * Math.PI / 180;
    weight[bucket] += s; x[bucket] += Math.cos(rad) * s; y[bucket] += Math.sin(rad) * s;
  }
  if (!total || colourful / total < MIN_SHARE) return '';
  const top = weight.indexOf(Math.max(...weight));
  const hue = Math.round((Math.atan2(y[top], x[top]) * 180 / Math.PI + 360) % 360);
  return `hsl(${hue} ${SATURATION}% ${shellLightness(hue)}%)`;
}

/** A number from the text (a slug), the same every time. */
function slugHash(key) {
  let n = 0;
  for (const ch of String(key || '')) n = (n * 31 + ch.codePointAt(0)) >>> 0;
  return n;
}

/** One of the brighter handheld colours, chosen by the text (a slug), the same every time. */
export function fallbackShell(key) {
  return FALLBACKS[slugHash(key) % FALLBACKS.length].hex;
}

// The original handheld's grey cartridge, solid rather than clear.
export const GREY_SHELL = '#9c9ba1';
const GREY_EVERY = 4; // about one game in four

/**
 * Whether a game comes in the original grey: picked by its slug, so it never changes, and
 * independent of the cover. No slug (an upload not yet named) means no.
 */
export function isGreyCart(key) {
  // (dividing by 17 first spreads the grey ones out along today's shelf)
  return Boolean(key) && Math.floor(slugHash(key) / 17) % GREY_EVERY === 2;
}

function shellFromImage(img) {
  try {
    const canvas = document.createElement('canvas');
    const w = canvas.width = Math.min(img.naturalWidth, MAX_SIDE);
    const h = canvas.height = Math.min(img.naturalHeight, MAX_SIDE);
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(img, 0, 0, w, h);
    return shellFromPixels(ctx.getImageData(0, 0, w, h).data);
  } catch {
    return ''; // no canvas, or a cover from another origin
  }
}

function setShell(cart, colour, kind = '') {
  cart.style.setProperty('--shell', colour);
  cart.dataset.tint = kind;
}

/** Back to the plain grey plastic. */
export function clearTint(cart) {
  cart.style.removeProperty('--shell');
  delete cart.dataset.tint;
}

/**
 * Tint `cart` from its cover `img` now and each time the image loads; `key` (the slug) picks the
 * fallback colour, or the original grey for about one game in four. A cover that fails to load
 * leaves the fallback.
 */
export function tintCart(cart, img, key) {
  if (isGreyCart(key)) {
    setShell(cart, GREY_SHELL, 'grey');
    return;
  }
  const apply = () => setShell(cart, shellFromImage(img) || fallbackShell(key));
  img.addEventListener('load', apply);
  img.addEventListener('error', () => setShell(cart, fallbackShell(key)));
  if (img.complete && img.naturalWidth) apply();
  else if (img.getAttribute('src')) setShell(cart, fallbackShell(key));
}
