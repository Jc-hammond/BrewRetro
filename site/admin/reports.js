// Reports about live games: the open ones, oldest first, each shown with the game's cover and
// title from the live library, and one in full with the details, a link to the live game and
// Dismiss (deletes the report, as `review.py dismiss`). Taking a game down is still
// remove_game.py plus a push, so the page says exactly how.
import { copyText } from '../assets/js/clipboard.js';
import { el } from '../assets/js/dom.js';
import { request } from './api.js';
import { cartridge } from './cartridge.js';
import { setViewKeys } from './keys.js';
import { loadLibrary } from './library.js';
import { setCounts } from './nav.js';
import { publicGameUrl } from './slug.js';
import {
  bar, confirmAction, failureState, formatTime, lcdState, plural, setStatus, sheetList, showView, startView, timeAgo, whileBusy,
} from './ui.js';

const REASONS = {
  broken: { word: 'Doesn’t work', tone: 'plain', means: 'The reporter says the game doesn’t start or doesn’t play properly.' },
  not_original: { word: 'Not their own work', tone: 'warn', means: 'The reporter thinks it copies someone else’s game, characters, music or art.' },
  offensive: { word: 'Offensive', tone: 'warn', means: 'The reporter finds something in the game or its page offensive.' },
  other: { word: 'Something else', tone: 'plain', means: 'The reporter explains in the details.' },
};
const reasonOf = (r) => REASONS[r] || { word: String(r || 'Unknown'), tone: 'plain', means: '' };
const reasonBadge = (r) => el('span', { class: `reason reason-${reasonOf(r).tone}` }, reasonOf(r).word);

/** The reported game as the library shows it, or a stand-in when it isn't in the live catalog. */
function gameOf(library, slug) {
  return library.bySlug.get(slug) || { slug, title: slug || 'Unknown game', creator: '', cover: null, missing: true };
}

function liveLink(slug, label = 'Open the live game') {
  return el('a', { class: 'btn', href: publicGameUrl(slug), target: '_blank', rel: 'noopener', 'aria-keyshortcuts': 'O' },
    label, el('span', { 'aria-hidden': 'true' }, ' ↗'));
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
        el('span', { class: 'report-sub' }, reasonBadge(r.reason), ' ', timeAgo(r.receivedAt))),
      el('span', { class: 'report-go', 'aria-hidden': 'true' }, '›')));
}

export async function showReports() {
  const live = startView(head('Reports', 'Loading the reports…'),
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
  setCounts({ reports: reports.length });
  if (!reports.length) {
    showView(head('Reports', 'Nothing open.'), lcdState('All clear', 'No open reports',
      'When a visitor reports a game in the library, it appears here.', el('a', { class: 'btn', href: '#home' }, 'Back to Home')));
    return;
  }
  showView(head('Reports', `${plural(reports.length, 'report')} about live games, oldest first.`),
    el('ul', { class: 'report-list' }, ...reports.map((r) => reportCard(r, library))));
}

/** How to take a game down: not a button here (removal edits the repository), so the exact steps. */
function takeDown(slug) {
  const command = `python3 tools/remove_game.py ${slug} --yes`;
  const copy = el('button', { type: 'button', class: 'btn btn-small' }, 'Copy');
  copy.addEventListener('click', async () => {
    setStatus((await copyText(command)) ? 'Copied the command.' : 'Couldn’t copy; select the command instead.', 'ok');
  });
  return el('details', { class: 'more-details takedown' },
    el('summary', {}, 'How to take this game down'),
    el('ol', { class: 'steps' },
      el('li', {}, 'In the project folder on your computer, run:', el('span', { class: 'command' }, el('code', {}, command), copy)),
      el('li', {}, 'It prints a command that bans the ROM, so it can’t simply be uploaded again. Run that too (or ban it later under Bans).'),
      el('li', {}, 'Commit and push. Cloudflare redeploys and the game is gone in a minute or two.'),
      el('li', {}, 'Come back and dismiss this report.')));
}

export async function showReport(id) {
  const live = startView(head('Report', 'Loading the report…'));
  let rep;
  let library;
  try {
    [rep, library] = await Promise.all([request(`reports/${encodeURIComponent(id)}`), loadLibrary()]);
  } catch (err) {
    if (!live()) return;
    if (err.status === 404) {
      showView(head('Report', ''), lcdState('Not found', 'This report isn’t open', 'It was dismissed already, or the link is wrong.',
        el('a', { class: 'btn btn-primary', href: '#reports' }, 'See open reports')));
    } else if (err.status !== 401) {
      showView(head('Report', ''), failureState(err, () => showReport(id)));
    }
    return;
  }
  if (!live()) return;
  const game = gameOf(library, rep.slug);
  const reason = reasonOf(rep.reason);
  const dismiss = el('button', { type: 'button', class: 'btn', 'aria-keyshortcuts': 'D', 'aria-describedby': 'dismiss-line' }, 'Dismiss report');
  // Look first, then decide: the live game, then Dismiss (taking it down is the steps below).
  const actions = el('div', { class: 'report-actions' },
    game.missing ? null : el('div', { class: 'decide-choice' }, liveLink(rep.slug), el('p', { class: 'decide-line' }, 'Opens in a new tab')),
    el('div', { class: 'decide-choice' }, dismiss, el('p', { class: 'decide-line', id: 'dismiss-line' }, 'Deletes this report; the game stays in the library')));

  async function doDismiss() {
    const ok = await confirmAction({ title: 'Dismiss this report?', text: 'The report is deleted for good. The game stays in the library.', ok: 'Dismiss', tone: 'primary' });
    if (!ok) return;
    try {
      await whileBusy(dismiss, 'Dismissing…', actions, () => request(`reports/${encodeURIComponent(id)}`, { method: 'DELETE' }));
      setStatus(`Dismissed the report about “${game.title}”.`, 'ok');
      location.replace('#reports');
    } catch (err) {
      setStatus(`Not dismissed: ${err.message}`, 'bad');
    }
  }
  dismiss.addEventListener('click', doDismiss);
  setViewKeys({ d: doDismiss, o: () => { if (!game.missing) window.open(publicGameUrl(rep.slug), '_blank', 'noopener'); } });

  showView(
    el('nav', { class: 'desk-top', 'aria-label': 'Reports' }, el('a', { class: 'crumb', href: '#reports' }, '← Reports')),
    el('div', { class: 'report-desk' },
      el('div', { class: 'report-game-col' },
        cartridge(game, { cls: 'cart-preview', eager: true }),
        game.missing ? el('p', { class: 'box-note' }, `“${rep.slug}” isn’t in the live library (any more). If it was taken down, dismiss this report.`) : null),
      el('div', { class: 'report-body' },
        el('h1', { class: 'desk-title' }, `Report about ${game.title}`),
        el('p', { class: 'desk-byline' }, reasonBadge(rep.reason), ' ', timeAgo(rep.receivedAt, 'sent ')),
        el('section', { class: 'sheet', 'aria-labelledby': 'report-what' },
          el('h2', { class: 'box-h', id: 'report-what' }, reason.word),
          reason.means ? el('p', {}, reason.means) : null,
          rep.details ? el('blockquote', { class: 'report-details long-text' }, rep.details) : el('p', { class: 'box-note' }, 'No details given.')),
        el('section', { class: 'sheet', 'aria-labelledby': 'report-private' },
          el('h2', { class: 'box-h', id: 'report-private' }, 'Only you see this'),
          sheetList([
            ['Reporter’s email', rep.contactEmail ? el('span', {}, el('a', { href: `mailto:${rep.contactEmail}` }, rep.contactEmail), el('span', { class: 'private-tag' }, 'Never publish')) : null],
            ['Sent', formatTime(rep.receivedAt)],
            ['Report id', el('code', {}, rep.id)],
            ['Game', el('code', {}, rep.slug)],
          ])),
        actions,
        takeDown(rep.slug))));
}
