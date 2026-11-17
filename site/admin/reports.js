// Reports about live games: the open ones, oldest first, each shown with the game's cover and
// title from the live library, and one in full with the details, a link to the live game, Remove
// game (the Library's own dialog, games.js) and Dismiss (deletes the report, as `review.py
// dismiss`). With publishing off, taking a game down is remove_game.py plus a push, so the page
// says exactly how instead.
import { copyText } from '../assets/js/clipboard.js';
import { el } from '../assets/js/dom.js';
import { ApiFailure, request } from './api.js';
import { cartridge } from './cartridge.js';
import { removeButton, removeGame } from './games.js';
import { isGone, markGone, withoutGone } from './gone.js';
import { setViewKeys } from './keys.js';
import { loadLibrary } from './library.js';
import { setCounts } from './nav.js';
import { publicGameUrl } from './slug.js';
import {
  bar, confirmAction, failureState, lcdState, setStatus, sheetList, showView, startView, timeAgo, whileBusy,
} from './ui.js';

// The reason as the report form offers it; the badge is the only place it is said.
const REASONS = {
  broken: { word: 'Doesn’t work', tone: 'plain' },
  not_original: { word: 'Not their own work', tone: 'warn' },
  offensive: { word: 'Offensive', tone: 'warn' },
  other: { word: 'Something else', tone: 'plain' },
};
const reasonOf = (r) => REASONS[r] || { word: String(r || 'Unknown'), tone: 'plain' };
const reasonBadge = (r) => el('span', { class: `reason reason-${reasonOf(r).tone}` }, reasonOf(r).word);

/** The reported game as the library shows it, or a stand-in when it isn't in the live catalog. */
function gameOf(library, slug) {
  return library.bySlug.get(slug) || { slug, title: slug || 'Unknown game', creator: '', cover: null, missing: true };
}

/** The live game in a new tab: the arrow says "new tab" to the eye, the hidden words to a screen reader. */
function liveLink(slug) {
  return el('a', { class: 'btn', href: publicGameUrl(slug), target: '_blank', rel: 'noopener', 'aria-keyshortcuts': 'O', title: 'Open the live game (O)' },
    'Open the live game', el('span', { 'aria-hidden': 'true' }, '↗'), el('span', { class: 'visually-hidden' }, ' (new tab)'));
}

function head(title, text) {
  return el('header', { class: 'view-head' }, el('div', {}, el('h1', {}, title), text ? el('p', { class: 'lede' }, text) : null));
}

function reportCard(r, library) {
  const game = gameOf(library, r.slug);
  return el('li', {},
    el('a', { class: 'report-card', href: `#reports/${encodeURIComponent(r.id)}` },
      el('span', { class: 'report-thumb' }, game.cover ? el('img', { class: 'cover', src: game.cover, alt: '', width: '160', height: '144', loading: 'lazy' }) : null),
      el('span', { class: 'report-main' },
        el('span', { class: 'report-game' }, game.title),
        game.creator ? el('span', { class: 'report-by' }, `by ${game.creator}`) : null,
        el('span', { class: 'report-sub' }, reasonBadge(r.reason), ' ', timeAgo(r.receivedAt, 'Sent'))),
      el('span', { class: 'report-go', 'aria-hidden': 'true' }, '›')));
}

export async function showReports() {
  const live = startView(head('Reports', 'Loading…'),
    el('ul', { class: 'report-list', 'aria-hidden': 'true' }, ...[0, 1].map(() => el('li', {}, el('span', { class: 'report-card is-blank' }, el('span', { class: 'report-thumb' }), bar('40%'))))));
  let reports;
  let library;
  try {
    [{ reports }, library] = await Promise.all([request('reports'), loadLibrary()]);
  } catch (err) {
    if (live() && err.status !== 401) showView(head('Reports', ''), failureState(err, showReports));
    return;
  }
  if (!live()) return;
  reports = withoutGone('reports', reports); // the server may still list one dismissed a moment ago
  setCounts({ reports: reports.length });
  if (!reports.length) {
    showView(head('Reports', ''), lcdState('All clear', 'When a player reports a live game, it shows up here.'));
    return;
  }
  // The count is on the tab, so the line says what these are and their order.
  showView(head('Reports', 'About live games, oldest first.'),
    el('ul', { class: 'report-list' }, ...reports.map((r) => reportCard(r, library))));
}

/** How to take a game down when publishing is off (no Remove game button then): the exact steps. */
function takeDown(slug) {
  const command = `python3 tools/remove_game.py ${slug} --yes`;
  const copy = el('button', { type: 'button', class: 'btn btn-small' }, 'Copy');
  copy.addEventListener('click', async () => {
    if (await copyText(command)) setStatus('Copied.', 'ok');
    else setStatus('Couldn’t copy. Select the command instead.', 'bad');
  });
  return el('details', { class: 'more-details takedown' },
    el('summary', {}, 'How to take this game down'),
    el('ol', { class: 'steps' },
      el('li', {}, 'In the project folder, run:', el('span', { class: 'command' }, el('code', {}, command), copy)),
      el('li', {}, 'Run the ban command it prints, so the ROM can’t be sent again.'),
      el('li', {}, 'Commit and push. The game is gone in a minute or two.'),
      el('li', {}, 'Dismiss this report.')));
}

export async function showReport(id, session) {
  const live = startView(head('Report', 'Loading…'));
  let rep;
  let library;
  try {
    if (isGone('reports', id)) throw new ApiFailure(404, 'not_found', 'Dismissed already.');
    [rep, library] = await Promise.all([request(`reports/${encodeURIComponent(id)}`), loadLibrary()]);
  } catch (err) {
    if (!live()) return;
    if (err.status === 404) {
      showView(head('Report', ''), lcdState('Not found', 'This report was dismissed already, or the link is wrong.',
        el('a', { class: 'btn btn-primary', href: '#reports' }, 'Open reports')));
    } else if (err.status !== 401) {
      showView(head('Report', ''), failureState(err, () => showReport(id, session)));
    }
    return;
  }
  if (!live()) return;
  const game = gameOf(library, rep.slug);
  const dismiss = el('button', { type: 'button', class: 'btn', 'aria-keyshortcuts': 'D', title: 'Dismiss (D)' }, 'Dismiss');
  // Look first, then decide: the live game, Remove game, then Dismiss. What each does is said
  // once, in its dialog. With publishing off the steps below take Remove game's place.
  const canRemove = !game.missing && session.publishing;
  const remove = canRemove ? removeButton(session, 'Remove game', '') : null;
  const actions = el('div', { class: 'actions report-actions' }, game.missing ? null : liveLink(rep.slug), remove, dismiss);
  if (remove) {
    remove.addEventListener('click', async () => {
      // The game is then gone from the library, so the report says so; dismissing it is next.
      if (await removeGame(game, session, remove, actions)) showReport(id, session);
    });
  }

  async function doDismiss() {
    const ok = await confirmAction({ title: 'Dismiss this report?', text: 'The report is deleted. The game stays live.', ok: 'Dismiss', tone: 'primary' });
    if (!ok) return;
    try {
      await whileBusy(dismiss, 'Dismissing…', actions, () => request(`reports/${encodeURIComponent(id)}`, { method: 'DELETE' }));
      markGone('reports', id);
      setStatus(`Dismissed the report about “${game.title}”.`, 'ok');
      location.replace('#reports');
    } catch (err) {
      setStatus(`Couldn’t dismiss: ${err.message}`, 'bad');
    }
  }
  dismiss.addEventListener('click', doDismiss);
  setViewKeys({ d: doDismiss, o: () => { if (!game.missing) window.open(publicGameUrl(rep.slug), '_blank', 'noopener'); } });

  showView(el('div', { class: 'report-view' },
    el('nav', { class: 'desk-top', 'aria-label': 'Reports' }, el('a', { class: 'crumb', href: '#reports' }, '← Reports')),
    el('div', { class: 'report-desk' },
      el('div', { class: 'report-game-col' },
        cartridge(game, { cls: 'cart-preview', eager: true }),
        game.missing ? el('p', { class: 'box-note' }, `“${rep.slug}” isn’t live any more. If you took it down, dismiss this report.`) : null),
      el('div', { class: 'report-body' },
        el('h1', { class: 'desk-title' }, `Report about ${game.title}`),
        el('p', { class: 'desk-byline' }, reasonBadge(rep.reason), ' ', timeAgo(rep.receivedAt, 'Sent')),
        el('section', { class: 'sheet', 'aria-labelledby': 'report-what' },
          el('h2', { class: 'box-h', id: 'report-what' }, 'Details'),
          rep.details ? el('blockquote', { class: 'report-details long-text' }, rep.details) : el('p', { class: 'box-note' }, 'None given.')),
        el('section', { class: 'sheet', 'aria-labelledby': 'report-private' },
          el('h2', { class: 'box-h', id: 'report-private' }, 'Only you see this'),
          sheetList([
            ['Reporter’s email', rep.contactEmail ? el('a', { href: `mailto:${rep.contactEmail}` }, rep.contactEmail) : null],
            ['ID', el('code', {}, rep.id)],
          ])),
        actions,
        game.missing || session.publishing ? null : takeDown(rep.slug)))));
}
