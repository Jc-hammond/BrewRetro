/*
 * Player configuration: URL parameters, the values shared with the rest of
 * the project, the Game Boy's fixed facts and the player's own tuning.
 * Nothing in here touches the DOM.
 */

/* ---- Shared with the rest of the project -------------------------------
 * Each value below has copies elsewhere; change them together:
 *   - site/assets/js/contract.js (message source, storage keys, shell
 *     table, slug rules, voter format) and the site's users of them;
 *   - site/_worker.js and tools/rules.py (slug rules, voter format);
 *   - play/index.html's pre-paint script (shell table, storage key, layout
 *     rule) and the .swatch colours in play/player.css;
 *   - docs/ARCHITECTURE.md, which documents all of them. */

/** `source` of every message the player posts, `target` of every command it accepts. */
export const MSG_SOURCE = 'brew-retro-player';

/** localStorage: the chosen shell colour id. */
export const SHELL_KEY = 'brew-retro:shell';
/** localStorage: the anonymous voter id, VOTER_BYTES random bytes as lowercase hex. */
export const VOTER_KEY = 'brew-retro:voter';
export const VOTER_BYTES = 16;
export const VOTER_RE = /^[0-9a-f]{32}$/;

export const DEFAULT_SHELL = 'wave';
export const SHELLS = {
  wave: { name: 'Wave', hex: '#2F7FE0' },
  inferno: { name: 'Inferno', hex: '#E0452B' },
  leaf: { name: 'Leaf', hex: '#3FA65A' },
  bubblegum: { name: 'Bubblegum', hex: '#F06BA8' },
  volt: { name: 'Volt', hex: '#F2C230' },
  midnight: { name: 'Midnight', hex: '#2B2B33' },
};

export const SLUG_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/;
export const SLUG_MAX_LENGTH = 48;

/** ROM and cover URLs carry `?v=` and this many hex digits of the ROM's SHA-256: they are cached
 *  for a day, and an update of a game replaces them under the same names (contract.js). */
export const ASSET_VERSION_LENGTH = 12;

/** Device layout when the viewport's width / height is at most this. */
export const DEVICE_MAX_ASPECT = 0.8;

/* ---- URL parameters ---------------------------------------------------- */

const params = new URLSearchParams(location.search);
/** ?g=<slug>: the catalog game to play. */
export const slug = params.get('g') || '';
/** ?local=1 (only without g): the parent frame sends the ROM; nothing is saved or counted. */
export const localMode = !slug && params.get('local') === '1';
/** ?ui=device | ?ui=screen forces a layout; '' chooses from the viewport. */
const ui = params.get('ui');
export const forcedLayout = ui === 'device' || ui === 'screen' ? ui : '';
/** ?debug=1 exposes read-only diagnostics on window (see debug.js). */
export const debug = params.has('debug');

/* ---- Paths (relative to play/) ----------------------------------------- */

export const SITE_ROOT = '../';
export const CATALOG_URL = '../games.json';
export const PLAYS_URL = '../api/plays';
export const BINJGB_JS = '../vendor/binjgb/binjgb.js';
export const BINJGB_WASM = '../vendor/binjgb/binjgb.wasm';

/* ---- Game Boy ---------------------------------------------------------- */

export const SCREEN_WIDTH = 160;
export const SCREEN_HEIGHT = 144;
/** Bit i of an input mask is BUTTONS[i]. */
export const BUTTONS = ['up', 'down', 'left', 'right', 'a', 'b', 'start', 'select'];
export const BIT = {};
BUTTONS.forEach((name, i) => { BIT[name] = 1 << i; });

/* ---- Tuning ------------------------------------------------------------ */

/** Battery saves are written this long after the game last wrote cartridge RAM. */
export const SAVE_DEBOUNCE_MS = 750;
/** The screen layout's control bar hides after this long without the mouse. */
export const BAR_IDLE_MS = 2200;
/** Local mode: the title the parent sends is trimmed to this, or replaced when empty. */
export const LOCAL_TITLE_MAX_LENGTH = 60;
export const LOCAL_TITLE_FALLBACK = 'Your game';
