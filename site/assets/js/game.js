// game.html?g=<slug>: one game. The handheld player, Download, the three Codex prompts
// (install, try on device, remix), sharing, plays and likes, the details, and Report (whose
// form, report.js, is only loaded when the button is first pressed).
import { absUrl, findGame, gamePageHref, libraryHref, loadCatalog, playerHref } from './catalog.js';
import { copyText } from './clipboard.js';
import { PLAYER_MESSAGE_TAG, SLUG_RE } from './contract.js';
import { bringIntoView, el, icon, verifiedBadge } from './dom.js';
import { colourSupport, formatDate, formatSize, formatSizeShort, tagLabel } from './format.js';
import { playsAndLike } from './like.js';
import { embedSnippet, installPrompt, remixPrompt, tryOnDevicePrompt } from './prompts.js';
import { applyShell } from './shell.js';
import { initPage } from './site.js';
import { loadStats } from './stats.js';

initPage();
const statsReady = loadStats();

const STATUS_CLEAR_MS = 6000;
const REVEAL_MAX_HEIGHT_PX = 520;
// Links from catalog data point at sites we don't vouch for: no ranking credit, no window.opener.
const OUTBOUND_REL = 'nofollow ugc noopener';

const root = document.getElementById('game-root');
const slug = new URLSearchParams(location.search).get('g') || '';

const IC = {
  download: ['M12 3v12', 'm7 10 5 5 5-5', 'M5 21h14'],
  chip: ['M7 3h10v18H7z', 'M10 7h4', 'M10 17h4'],
  stream: ['M4 12a8 8 0 0 1 16 0', 'M7.5 12a4.5 4.5 0 0 1 9 0', 'M12 12v8'],
  remix: ['M16 3h5v5', 'M4 20 21 3', 'M21 16v5h-5', 'm15 15 6 6', 'M4 4l5 5'],
  link: ['M10 14a5 5 0 0 0 7 0l3-3a5 5 0 0 0-7-7l-1 1', 'M14 10a5 5 0 0 0-7 0l-3 3a5 5 0 0 0 7 7l1-1'],
  code: ['m8 8-5 4 5 4', 'm16 8 5 4-5 4'],
  share: ['M12 3v13', 'm7 8 5-5 5 5', 'M5 13v8h14v-8'],
  copy: ['M9 9h11v11H9z', 'M5 15H4V4h11v1'],
  warn: ['M12 3 2 21h20L12 3z', 'M12 10v5', 'M12 18h.01'],
  flag: ['M5 21V4', 'M5 4h12l-2.5 4.5L17 13H5'],
};

/* ------------------------------------------------------------------ */
/* The player starts loading right away, in parallel with games.json.  */

let iframe = null;
if (SLUG_RE.test(slug)) {
  iframe = el('iframe', {
    src: playerHref(slug),
    title: 'Game player',
    allow: 'fullscreen; gamepad; autoplay',
  });
  document.getElementById('device').append(iframe);
}

function playerIsFull() {
  return iframe.parentElement.classList.contains('is-full');
}

/** Fill the window with the player, or put it back in the page, and tell the player which. */
function setPlayerFull(on) {
  iframe.parentElement.classList.toggle('is-full', on);
  iframe.contentWindow.postMessage({ target: PLAYER_MESSAGE_TAG, type: 'page-fullscreen', on }, location.origin);
}

// The player's shell colour picker re-tints the page (it also writes the storage key), and a
// game that starts gets the whole handheld on screen (on a short phone its keys begin below it).
// Once it is ready the player is told this page can fill the window with it.
// The player's fullscreen button then asks for that (and for the browser's own fullscreen on top,
// where there is one).
window.addEventListener('message', (e) => {
  if (!iframe || e.source !== iframe.contentWindow || e.origin !== location.origin) return;
  const d = e.data;
  if (!d || d.source !== PLAYER_MESSAGE_TAG) return;
  if (d.type === 'shell' && typeof d.shell === 'string') applyShell(d.shell);
  else if (d.type === 'started') bringIntoView(iframe.parentElement);
  else if (d.type === 'ready') setPlayerFull(false);
  else if (d.type === 'toggle-page-fullscreen') setPlayerFull(typeof d.on === 'boolean' ? d.on : !playerIsFull());
});

// Esc puts the player back in the page (when the keyboard is in the page; the player has F).
window.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && iframe && playerIsFull()) setPlayerFull(false);
});

/* ------------------------------------------------------------------ */
/* Page states                                                         */

// For a known game the worker has already written this title and description into the HTML
// (gameHead in _worker.js, with the canonical link, link-preview tags and schema.org data, which
// this page leaves alone); render() sets the very same text, so the two never disagree.
function setMeta(title, description) {
  document.title = title;
  document.querySelector('meta[name="description"]').content = description;
}

/** Replace the page with an LCD readout: no game chosen, not found, or the catalog failed. */
function showMessage(code, title, text, { retry } = {}) {
  setMeta(`${title} — Brew Retro`, text);
  const buttons = el('div', { class: 'actions' }, el('a', { class: 'btn btn-primary', href: 'index.html' }, 'Browse the library'));
  if (retry) {
    const btn = el('button', { type: 'button', class: 'btn' }, 'Try again');
    btn.addEventListener('click', retry);
    buttons.prepend(btn);
  }
  iframe = null;
  root.replaceChildren(
    el('p', { class: 'crumbs' }, el('a', { href: 'index.html' }, '← All games')),
    el('section', { class: 'state', 'aria-labelledby': 'msg-title' },
      el('p', { class: 'state-lcd', 'aria-hidden': 'true' }, code),
      el('h1', { id: 'msg-title' }, title),
      el('p', {}, text),
      buttons),
  );
  root.removeAttribute('aria-busy');
}

function button(label, iconPaths, cls = 'btn') {
  return el('button', { type: 'button', class: cls }, icon(iconPaths), label);
}

/* ------------------------------------------------------------------ */
/* Status line and the copied-text box                                 */

/**
 * Every copy button shows what it copied in a readable, selectable box, so it can be copied by
 * hand when the clipboard is unavailable. `say` puts a message in the status line.
 */
function copyFeedback() {
  const status = el('p', { class: 'status', role: 'status', 'aria-live': 'polite' });
  const title = el('h2', { id: 'reveal-title', class: 'label' });
  const text = el('textarea', { readonly: true, spellcheck: 'false', rows: '10', 'aria-labelledby': 'reveal-title' });
  const copyAgain = button('Copy again', IC.copy, 'btn btn-small');
  const reveal = el('section', { class: 'reveal', hidden: true, 'aria-labelledby': 'reveal-title' },
    el('div', { class: 'reveal-head' }, title, copyAgain),
    text);
  let label = '';
  let statusTimer = 0;

  function say(msg) {
    clearTimeout(statusTimer);
    status.textContent = '';
    // Set it on the next frame so a repeated message is announced again.
    requestAnimationFrame(() => {
      status.textContent = msg;
      statusTimer = setTimeout(() => { status.textContent = ''; }, STATUS_CLEAR_MS);
    });
  }

  function fitText() {
    text.style.height = 'auto';
    text.style.height = `${Math.min(text.scrollHeight + 4, REVEAL_MAX_HEIGHT_PX)}px`;
  }

  async function offer(newLabel, value, doneMsg) {
    label = newLabel;
    title.textContent = newLabel;
    text.value = value;
    reveal.hidden = false;
    fitText();
    if (await copyText(value, text)) say(doneMsg);
    else {
      text.focus();
      text.select();
      say(`Couldn’t copy automatically. The ${newLabel.toLowerCase()} is selected below; copy it by hand.`);
    }
  }

  copyAgain.addEventListener('click', () => offer(label, text.value, `${label} copied.`));
  window.addEventListener('resize', () => { if (!reveal.hidden) fitText(); }, { passive: true });
  return { status, reveal, say, offer };
}

/* ------------------------------------------------------------------ */
/* The game                                                            */

function creatorLink(game) {
  return game.creator.url
    ? el('a', { href: game.creator.url, rel: OUTBOUND_REL }, game.creator.name)
    : game.creator.name;
}

function heading(game, say) {
  const head = el('div', { class: 'game-head' },
    el('h1', {}, game.title),
    el('p', { class: 'byline' }, 'by ', game.creator.url ? creatorLink(game) : el('span', {}, game.creator.name)),
    game.verifiedOnChromatic ? verifiedBadge() : null,
    playsAndLike(game, statsReady, say),
    game.description ? el('p', { class: 'desc' }, game.description) : null);
  if (game.tags.length) {
    const tags = el('ul', { class: 'tag-list', 'aria-label': 'Tags' });
    for (const t of game.tags) tags.append(el('li', {}, el('a', { class: 'tag', href: libraryHref({ tag: t }) }, tagLabel(t))));
    head.append(tags);
  }
  return head;
}

/** Download, Install, then the secondary actions, in that order of prominence. */
function actions(game, { pageUrl, romUrl, playerUrl }, { status, reveal, say, offer }) {
  const urls = { romUrl, pageUrl };
  const download = el('a', {
    class: 'btn btn-primary btn-big',
    href: game.rom.url,
    download: `${game.slug}.gbc`,
    type: 'application/octet-stream',
  }, icon(IC.download), 'Download .gbc');
  const sizeNote = el('p', { class: 'size-note' },
    `${formatSizeShort(game.rom.sizeBytes)} ROM · ${colourSupport(game.rom.cgb)}`);

  const installBtn = button('Install on Chromatic', IC.chip, 'btn btn-big');
  installBtn.setAttribute('aria-describedby', 'install-reqs');
  installBtn.addEventListener('click', () => offer(
    'Install prompt', installPrompt(game, urls),
    'Install prompt copied. Paste it into Codex with your Chromatic connected.'));

  const installBox = el('section', { class: 'box install-box', 'aria-labelledby': 'install-title' },
    el('h2', { id: 'install-title', class: 'side-h' }, 'Install on your Chromatic'),
    installBtn,
    el('div', { id: 'install-reqs' },
      el('ul', {},
        el('li', {}, 'A Chromatic with Developer Mode activated (the activation code ships with the Codex Edition).'),
        el('li', {}, 'The Codex desktop app with the ModRetro Chromatic plugin.'),
        el('li', {}, 'A writable cartridge and a USB data cable.')),
      el('p', { class: 'warning' }, icon(IC.warn),
        el('span', {}, el('strong', {}, 'Installing erases the game and possibly the saves on the cartridge.')))),
    el('p', { class: 'more' }, el('a', { href: 'about.html#install' }, 'How installing works')));

  const tryBtn = button('Try on device', IC.stream);
  tryBtn.addEventListener('click', () => offer(
    'Try-on-device prompt', tryOnDevicePrompt(game, urls),
    'Try-on-device prompt copied. Paste it into Codex; nothing is written to the cartridge.'));
  const remixBtn = button('Remix', IC.remix);
  remixBtn.addEventListener('click', () => offer(
    'Remix prompt', remixPrompt(game),
    'Remix prompt copied. Paste it into Codex to start your own game.'));

  const linkBtn = button('Copy link', IC.link);
  linkBtn.addEventListener('click', () => offer('Page link', pageUrl, 'Link copied.'));
  const embedBtn = button('Copy embed code', IC.code);
  embedBtn.addEventListener('click', () => offer('Embed code', embedSnippet(game, playerUrl), 'Embed code copied.'));
  const shareRow = el('div', { class: 'btn-row' }, linkBtn, embedBtn);
  if (typeof navigator.share === 'function') {
    const shareBtn = button('Share…', IC.share);
    shareBtn.addEventListener('click', async () => {
      try {
        await navigator.share({ title: `${game.title} on Brew Retro`, text: game.description, url: pageUrl });
      } catch (err) {
        if (err && err.name !== 'AbortError') say('Sharing didn’t work here. Use Copy link instead.');
      }
    });
    shareRow.append(shareBtn);
  }

  const secondary = el('div', { class: 'secondary-actions' },
    el('h2', { class: 'side-h' }, 'More'),
    el('div', { class: 'btn-row' }, tryBtn, remixBtn),
    el('h2', { class: 'side-h' }, 'Share'),
    shareRow);

  return el('div', { class: 'action-stack' }, download, sizeNote, installBox, secondary, status, reveal);
}

function details(game, say) {
  const hashCopy = button('Copy', IC.copy, 'btn btn-small');
  hashCopy.setAttribute('aria-label', 'Copy SHA-256');
  hashCopy.addEventListener('click', async () => {
    const ok = await copyText(game.rom.sha256);
    say(ok ? 'SHA-256 copied.' : 'Couldn’t copy. Select the hash by hand.');
  });

  const facts = el('dl', { class: 'facts' });
  const fact = (k, ...v) => facts.append(el('dt', {}, k), el('dd', {}, ...v));
  fact('Creator', creatorLink(game));
  fact('Added', el('time', { datetime: game.addedAt || null }, formatDate(game.addedAt)));
  if (game.updatedAt) fact('Updated', el('time', { datetime: game.updatedAt }, formatDate(game.updatedAt)));
  fact('ROM size', formatSize(game.rom.sizeBytes));
  fact('Colour', colourSupport(game.rom.cgb));
  fact('License', game.license || 'Not stated');
  fact('Source', game.sourceUrl ? el('a', { href: game.sourceUrl, rel: OUTBOUND_REL }, 'View source') : 'Not shared');
  fact('Chromatic', game.verifiedOnChromatic ? 'Verified on real hardware' : 'Not verified on hardware yet');
  if (game.rom.sha256) {
    fact('SHA-256', el('span', { class: 'hash' }, el('code', {}, game.rom.sha256), hashCopy));
  }
  return el('section', { class: 'panel', 'aria-labelledby': 'details-title' },
    el('h2', { id: 'details-title' }, 'Details'), facts);
}

function reportButton(game, say) {
  const btn = button('Report a problem with this game', IC.flag, 'btn btn-small report-open');
  btn.setAttribute('aria-haspopup', 'dialog');
  btn.addEventListener('click', async () => {
    try {
      const { openReport } = await import('./report.js');
      openReport(game, btn);
    } catch (err) {
      console.warn(err);
      say('The report form didn’t load. Check your connection and try again.');
    }
  });
  return btn;
}

function controls(game, say) {
  const keys = (...names) => names.flatMap((k, i) => (i ? [' ', el('kbd', {}, k)] : [el('kbd', {}, k)]));
  const table = el('table', { class: 'keys' },
    el('caption', { class: 'visually-hidden' }, 'Keyboard controls'),
    el('thead', {}, el('tr', {}, el('th', { scope: 'col' }, 'Chromatic'), el('th', { scope: 'col' }, 'Keyboard'))),
    el('tbody', {},
      ...[
        ['D-pad', keys('←', '↑', '↓', '→')],
        ['A', keys('X')],
        ['B', keys('Z')],
        ['Start', keys('Enter')],
        ['Select', [el('kbd', {}, 'Shift'), ' or ', el('kbd', {}, 'Tab')]],
      ].map(([k, v]) => el('tr', {}, el('th', { scope: 'row' }, k), el('td', {}, ...v)))));

  return el('section', { class: 'panel', 'aria-labelledby': 'keys-title' },
    el('h2', { id: 'keys-title' }, 'Controls in the browser'),
    table,
    el('p', { class: 'small-note' }, 'Click the game first so it gets your key presses. Touch screens get on-screen buttons.'),
    el('p', { class: 'report-line' }, reportButton(game, say)));
}

/**
 * The creator's own line on the buttons ("D-pad moves, A jumps"), under the handheld, where it is
 * needed while playing; the keyboard table is further down. Nothing when the game has none.
 */
function howToPlay(game) {
  const old = document.getElementById('how-to-play');
  if (old) old.remove();
  if (!game.controls) return;
  const line = el('p', { class: 'how-to-play', id: 'how-to-play' },
    el('span', { class: 'label how-to-play-h' }, 'How to play'), ' ', el('span', {}, game.controls));
  document.getElementById('device').after(line);
}

function render(game) {
  const pageUrl = absUrl(gamePageHref(game.slug));
  const romUrl = absUrl(game.rom.url);
  const playerUrl = absUrl(playerHref(game.slug));

  setMeta(
    `${game.title} by ${game.creator.name} — Brew Retro`,
    game.description || `${game.title}, a homebrew Game Boy Color game on Brew Retro.`,
  );
  if (iframe) iframe.title = `${game.title} — playable in your browser`;
  howToPlay(game);

  const feedback = copyFeedback();
  const side = el('div', { class: 'side-col' },
    heading(game, feedback.say),
    actions(game, { pageUrl, romUrl, playerUrl }, feedback),
    details(game, feedback.say),
    controls(game, feedback.say));
  document.getElementById('side').replaceWith(side);
  root.removeAttribute('aria-busy');
}

async function init() {
  if (!slug) {
    showMessage('No game', 'Pick a game', 'This page shows one game at a time, and no game was chosen.');
    return;
  }
  let games;
  try {
    games = await loadCatalog();
  } catch (err) {
    console.warn(err);
    showMessage('No signal', 'The game didn’t load', 'We couldn’t fetch the game list. Check your connection and try again.', {
      retry: () => location.reload(),
    });
    return;
  }
  const game = findGame(games, slug);
  if (!game) {
    showMessage('Not found', 'Game not found', 'We couldn’t find that game. It may have moved, or the link may be mistyped.');
    return;
  }
  render(game);
}

init();
