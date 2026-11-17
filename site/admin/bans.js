// Banned ROMs, oldest first: what was banned (the note kept with it, the live game it belongs to,
// or else the start of its hash), when, and Unban (the ROM may then be sent again).
import { el } from '../assets/js/dom.js';
import { request } from './api.js';
import { markGone, withoutGone } from './gone.js';
import { loadLibrary } from './library.js';
import { bar, confirmAction, failureState, lcdState, setStatus, showView, startView, timeAgo, whileBusy } from './ui.js';

const short = (sha) => `${sha.slice(0, 12)}…`;

function banCard(ban, library) {
  const live = library.bySha.get(ban.sha256);
  const unban = el('button', { type: 'button', class: 'btn btn-small' }, 'Unban');
  const what = ban.reason || (live ? `“${live.title}”` : `ROM ${short(ban.sha256)}`);
  const item = el('li', { class: 'ban-card' },
    el('div', { class: 'ban-main' },
      el('p', { class: 'ban-what' }, what),
      el('p', { class: 'ban-meta' }, timeAgo(ban.at, 'Banned'), live ? ' · still live' : ''),
      // The full hash on demand; when there is no note, the title already shows its start.
      el('details', { class: 'fine-print ban-hash' }, el('summary', {}, 'SHA-256'), el('code', { class: 'hash-text' }, ban.sha256))),
    unban);
  unban.addEventListener('click', async () => {
    const ok = await confirmAction({ title: 'Unban this ROM?', text: `${what} can be sent again.`, ok: 'Unban' });
    if (!ok) return;
    try {
      await whileBusy(unban, 'Unbanning…', item, () => request(`bans/${encodeURIComponent(ban.sha256)}`, { method: 'DELETE' }));
      markGone('bans', ban.sha256);
      setStatus(`Unbanned ${what}.`, 'ok');
      showBans();
    } catch (err) {
      setStatus(`Couldn’t unban: ${err.message}`, 'bad');
    }
  });
  return item;
}

function head(text) {
  return el('header', { class: 'view-head' }, el('div', {}, el('h1', {}, 'Bans'), text ? el('p', { class: 'lede' }, text) : null));
}

export async function showBans() {
  const live = startView(head('Loading…'), el('ul', { class: 'ban-list', 'aria-hidden': 'true' },
    el('li', { class: 'ban-card is-blank' }, bar('50%'))));
  let bans;
  let library;
  try {
    [{ bans }, library] = await Promise.all([request('bans'), loadLibrary()]);
  } catch (err) {
    if (live() && err.status !== 401) showView(head(''), failureState(err, showBans));
    return;
  }
  if (!live()) return;
  bans = withoutGone('bans', bans, 'sha256'); // the server may still list one lifted a moment ago
  if (!bans.length) {
    showView(head(''), lcdState('None', 'Reject & ban adds a ROM here, so it can’t be sent again.'));
    return;
  }
  showView(head('These exact ROMs can’t be sent again. Oldest first.'),
    el('ul', { class: 'ban-list' }, ...bans.map((b) => banCard(b, library))));
}
