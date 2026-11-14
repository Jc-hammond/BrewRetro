// Banned ROMs, oldest first: what was banned (the note kept with it, or the live game it belongs
// to), when, and Unban (the ROM may then be submitted again).
import { el } from '../assets/js/dom.js';
import { request } from './api.js';
import { loadLibrary } from './library.js';
import { bar, confirmAction, failureState, formatTime, lcdState, plural, setStatus, showView, startView, timeAgo, whileBusy } from './ui.js';

const short = (sha) => `${sha.slice(0, 12)}…`;

function banCard(ban, library) {
  const live = library.bySha.get(ban.sha256);
  const unban = el('button', { type: 'button', class: 'btn btn-small' }, 'Unban');
  const what = ban.reason || (live ? `“${live.title}” (still in the library)` : 'No note was kept');
  const item = el('li', { class: 'ban-card' },
    el('span', { class: 'ban-icon', 'aria-hidden': 'true' }, '⦸'),
    el('div', { class: 'ban-main' },
      el('p', { class: `ban-what${ban.reason || live ? '' : ' is-quiet'}` }, what),
      el('p', { class: 'ban-meta' }, 'Banned ', timeAgo(ban.at), ' · ', formatTime(ban.at)),
      el('details', { class: 'ban-hash' }, el('summary', {}, `ROM ${short(ban.sha256)}`), el('code', { class: 'hash-text' }, ban.sha256))),
    unban);
  unban.addEventListener('click', async () => {
    const ok = await confirmAction({ title: 'Lift this ban?', text: `This exact ROM (${short(ban.sha256)}) can be submitted again. Its note: ${what}`, ok: 'Unban' });
    if (!ok) return;
    try {
      await whileBusy(unban, 'Unbanning…', item, () => request(`bans/${encodeURIComponent(ban.sha256)}`, { method: 'DELETE' }));
      setStatus(`Lifted the ban on ROM ${short(ban.sha256)}.`, 'ok');
      showBans();
    } catch (err) {
      setStatus(`Not unbanned: ${err.message}`, 'bad');
    }
  });
  return item;
}

function head(text) {
  return el('header', { class: 'view-head' }, el('div', {}, el('h1', {}, 'Bans'), el('p', { class: 'lede' }, text)));
}

export async function showBans() {
  const live = startView(head('Loading the bans…'), el('ul', { class: 'ban-list', 'aria-hidden': 'true' },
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
  if (!bans.length) {
    showView(head('Nothing banned.'), lcdState('Empty', 'No banned ROMs',
      'Reject & ban on the review desk adds one here: that exact ROM is then refused if anyone uploads it again.'));
    return;
  }
  showView(head(`${plural(bans.length, 'ROM')} refused if anyone uploads ${bans.length === 1 ? 'it' : 'them'} again, oldest first.`),
    el('ul', { class: 'ban-list' }, ...bans.map((b) => banCard(b, library))));
}
