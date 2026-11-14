// Banned ROMs, oldest first, each with Unban (the ROM may then be submitted again).
import { el } from '../assets/js/dom.js';
import { request } from './api.js';
import { confirmAction, emptyState, failureState, formatTime, setStatus, showLoading, showView, whileBusy } from './ui.js';

function banRow(ban) {
  const unban = el('button', { type: 'button', class: 'btn btn-small' }, 'Unban');
  const item = el('li', { class: 'admin-ban' },
    el('code', { class: 'admin-hash' }, ban.sha256),
    el('span', { class: 'admin-row-meta' }, `${formatTime(ban.at)}${ban.reason ? ` · ${ban.reason}` : ''}`),
    unban);
  unban.addEventListener('click', async () => {
    if (!(await confirmAction('Lift this ban?', `ROM ${ban.sha256.slice(0, 12)}… can be submitted again.`, 'Unban'))) return;
    try {
      await whileBusy(unban, 'Unbanning…', item, () => request(`bans/${encodeURIComponent(ban.sha256)}`, { method: 'DELETE' }));
      setStatus(`Lifted the ban on ${ban.sha256.slice(0, 12)}…`, 'ok');
      showBans();
    } catch (err) {
      setStatus(`Not unbanned: ${err.message}`, 'bad');
    }
  });
  return item;
}

export async function showBans() {
  showLoading('the bans');
  let bans;
  try {
    ({ bans } = await request('bans'));
  } catch (err) {
    if (err.status !== 401) showView(failureState(err, showBans));
    return;
  }
  const heading = el('h1', {}, 'Bans');
  if (!bans.length) {
    showView(heading, emptyState('No banned ROMs', 'Reject & ban ROM on a submission adds one here.'));
    return;
  }
  showView(heading, el('p', { class: 'lede' }, 'These exact ROMs are refused when someone submits them.'),
    el('ul', { class: 'admin-list' }, ...bans.map(banRow)));
}
