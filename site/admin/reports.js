// Reports about live games: the open ones, oldest first, and one in full with a link to the game
// and Dismiss (deletes the report once dealt with, as `review.py dismiss`). Taking a game down is
// still remove_game.py plus a ban, so the page says so.
import { el } from '../assets/js/dom.js';
import { request } from './api.js';
import {
  confirmAction, emptyState, facts, failureState, formatTime, setStatus, setStatusAndGo, showLoading, showView, whileBusy,
} from './ui.js';

const REASONS = {
  broken: 'It doesn’t work',
  not_original: 'Not the uploader’s own work',
  offensive: 'Offensive',
  other: 'Something else',
};
const reasonText = (r) => REASONS[r] || String(r || 'Unknown');
const gameLink = (slug) => el('a', { href: `../game.html?g=${encodeURIComponent(slug)}`, target: '_blank', rel: 'noopener' }, slug);

export async function showReports() {
  showLoading('the reports');
  let reports;
  try {
    ({ reports } = await request('reports'));
  } catch (err) {
    if (err.status !== 401) showView(failureState(err, showReports));
    return;
  }
  const heading = el('h1', {}, 'Reports');
  if (!reports.length) {
    showView(heading, emptyState('No open reports', 'When a visitor reports a game, it appears here.'));
    return;
  }
  showView(heading, el('ul', { class: 'admin-list' }, ...reports.map((r) => el('li', {},
    el('a', { class: 'admin-row', href: `#reports/${encodeURIComponent(r.id)}` },
      el('span', { class: 'admin-row-main' },
        el('span', { class: 'admin-row-title' }, r.slug || 'unknown game'),
        el('span', { class: 'admin-row-meta' }, `${reasonText(r.reason)} · ${formatTime(r.receivedAt)}`)))))));
}

export async function showReport(id) {
  showLoading('the report');
  let rep;
  try {
    rep = await request(`reports/${encodeURIComponent(id)}`);
  } catch (err) {
    if (err.status === 404) showView(el('p', {}, el('a', { href: '#reports' }, '← All reports')), emptyState('Not open', 'It was dismissed or never existed.'));
    else if (err.status !== 401) showView(failureState(err, () => showReport(id)));
    return;
  }
  const dismiss = el('button', { type: 'button', class: 'btn' }, 'Dismiss');
  const actions = el('div', { class: 'actions' }, dismiss);
  dismiss.addEventListener('click', async () => {
    if (!(await confirmAction('Dismiss this report?', 'The report is deleted for good. The game stays in the library.', 'Dismiss'))) return;
    try {
      await whileBusy(dismiss, 'Dismissing…', actions, () => request(`reports/${encodeURIComponent(id)}`, { method: 'DELETE' }));
      setStatusAndGo(`Dismissed the report about ${rep.slug}.`, '#reports');
    } catch (err) {
      setStatus(`Not dismissed: ${err.message}`, 'bad');
    }
  });
  showView(
    el('p', { class: 'crumbs' }, el('a', { href: '#reports' }, '← All reports')),
    el('h1', {}, `Report: ${rep.slug}`),
    facts([
      ['Game', gameLink(rep.slug)],
      ['Reason', reasonText(rep.reason)],
      ['Details', el('span', { class: 'admin-text' }, rep.details || '(none)')],
      ['Contact', rep.contactEmail ? el('span', {}, rep.contactEmail, el('span', { class: 'admin-private' }, ' private: never publish')) : null],
      ['Received', formatTime(rep.receivedAt)],
      ['Id', el('code', {}, rep.id)],
    ]),
    el('p', { class: 'admin-note' }, 'To take the game down: ', el('code', {}, `python3 tools/remove_game.py ${rep.slug} --yes`),
      ', then ban its ROM under Bans or with the command it prints, and push.'),
    actions);
}
