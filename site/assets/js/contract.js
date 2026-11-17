// Values the site shares with the rest of Brew Retro. Changing one here means changing every
// copy, or the pieces stop agreeing (docs/ARCHITECTURE.md, "Validation limits and their copies"):
//   - site/play/config.js and the inline script in play/index.html: storage keys, shell
//     colours, the player message tag, slug and voter id formats;
//   - the inline <script> in the <head> of every site/*.html page: the non-default shell ids;
//   - site/_worker.js, tools/rules.py and tools/submission.py: slug and date formats, tags,
//     field limits, ROM and cover rules, the voter id format, the email shape, and the
//     moderation rules (hidden characters, https-only links, report reasons and limits), and
//     the feedback topics and limits;
//   - site/upload.html: its maxlength attributes repeat FIELD_LIMITS.

/** localStorage keys shared with the player. */
export const SHELL_KEY = 'brew-retro:shell';
export const VOTER_KEY = 'brew-retro:voter';
export const LIKES_KEY = 'brew-retro:likes';

/** The handheld's shell colours, which are also the site's accent (see the accent tokens in site.css). */
export const SHELLS = [
  { id: 'wave', name: 'Wave', hex: '#2F7FE0' },
  { id: 'inferno', name: 'Inferno', hex: '#E0452B' },
  { id: 'leaf', name: 'Leaf', hex: '#3FA65A' },
  { id: 'bubblegum', name: 'Bubblegum', hex: '#F06BA8' },
  { id: 'volt', name: 'Volt', hex: '#F2C230' },
  { id: 'midnight', name: 'Midnight', hex: '#2B2B33' },
];
export const DEFAULT_SHELL = 'wave';

/** `source` of messages from the player, and `target` of messages to it. */
export const PLAYER_MESSAGE_TAG = 'brew-retro-player';

/** Voter id: VOTER_BYTES random bytes, lowercase hex. */
export const VOTER_BYTES = 16;
export const VOTER_RE = /^[0-9a-f]{32}$/;

/** Catalog formats. */
export const SLUG_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/;
export const MAX_SLUG_LENGTH = 48;
export const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
export const TAGS = [
  'action', 'adventure', 'arcade', 'platformer', 'puzzle', 'racing',
  'rpg', 'shooter', 'sports', 'strategy', 'other',
];
export const MAX_TAGS = 3;

/** Maximum length of each submission text field, after trimming. */
export const FIELD_LIMITS = {
  title: 60,
  description: 280,
  controls: 160, // "How to play", one line (CONTROLS_MAX in site/_worker.js and tools/rules.py)
  creatorName: 40,
  creatorUrl: 200,
  sourceUrl: 200,
  license: 40,
  concept: 600,
  contactEmail: 120,
};

/** The shape an email address must have (the worker's EMAIL_SHAPE). */
export const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * Hidden and deceptive characters, refused in the submission text fields and in report details
 * (SPEC-V3-MODERATION rule 1a). Must match site/_worker.js and tools/rules.py: format characters
 * (Cf) except a zero-width joiner straight after a pictograph, so emoji sequences still work;
 * private-use characters (Co); three or more combining marks in a row. Test NFC-normalised text.
 */
export const HIDDEN_CHARS_RE = /\p{Co}|\p{M}{3,}|(?!\u200d)\p{Cf}|(?<!\p{Extended_Pictographic}[\ufe0f\u{1f3fb}-\u{1f3ff}]?)\u200d/u;

/** Links in submissions must use this protocol (rule 1b). Must match site/_worker.js and tools/rules.py. */
export const LINK_PROTOCOL = 'https:';

/** POST api/reports: the reasons, and the details length (required, from the minimum, unless `broken`). */
export const REPORT_REASONS = ['broken', 'not_original', 'offensive', 'other'];
export const REPORT_OPTIONAL_DETAILS_REASON = 'broken';
export const REPORT_DETAILS_MIN = 10;
export const REPORT_DETAILS_MAX = 500;

/**
 * POST api/feedback (about the site itself): the topics, the details limit and the limits of the
 * page and browser details the visitor may include. Must match site/_worker.js and tools/rules.py.
 */
export const FEEDBACK_KINDS = ['bug', 'feature', 'game', 'other'];
export const FEEDBACK_DETAILS_MAX = 2000;
export const FEEDBACK_PAGE_MAX = 300;
export const FEEDBACK_AGENT_MAX = 400;

/**
 * ROMs and covers are cached for a day (site/_headers) at addresses an update of the game keeps,
 * so their URLs carry `?v=` and this many hex digits of the ROM's SHA-256 (a new build, a new
 * address). Must match ASSET_VERSION_LENGTH in site/_worker.js and tools/rules.py, and
 * site/play/session.js.
 */
export const ASSET_VERSION_LENGTH = 12;

/** ROM and cover rules for submissions. */
export const MIN_ROM_BYTES = 32 * 1024;
export const MAX_ROM_BYTES = 2 * 1024 * 1024;
export const MAX_COVER_BYTES = 200 * 1024;
export const SCREEN_WIDTH = 160;
export const SCREEN_HEIGHT = 144;
