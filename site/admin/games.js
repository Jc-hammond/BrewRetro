// The Library: the live games as cartridges on the queue's shelf, newest first as the catalog
// lists them (../games.json), each with its URL name, which links to its public page, and Remove.
// Removing makes what `remove_game.py <slug> --yes` makes, as one commit (DELETE
// api/admin/games/<slug>), and can ban the ROM as well; what it does is said once, in the confirm
// dialog. A report about a live game opens the same dialog (reports.js).
import { el } from '../assets/js/dom.js';
import { request } from './api.js';
import { blankCartridge, cartridge } from './cartridge.js';
import { forgetLibrary, loadLibrary, markRemoved } from './library.js';
import { publicGameUrl } from './slug.js';
import { bar, confirmAction, failureState, lcdState, setStatus, showView, startView, whileBusy } from './ui.js';

const BAN_REASON_MAX = 200; // as the worker's BAN_REASON_MAX
const SKELETON_CARDS = 4;

/**
 * What removing does, for the confirm dialog, from where the server says it writes
 * (session.publishTarget): 'github' (a commit; Cloudflare redeploys) or 'site-folder' (serve.py
 * edits the files).
 */
function removeConsequence(target) {
  const after = 'Its plays and likes are kept. Only publishing it again brings it back.';
  return target === 'github'
    ? `It leaves the library in about a minute, but its files can stay cached for up to a day. ${after}`
    : `It’s deleted from this server’s site folder. Commit and push to take it off the live site. ${after}`;
}

/** A Remove button; with publishing off it looks disabled and says why in its tooltip, as Approve & publish does. */
export function removeButton(session, label = 'Remove', cls = 'btn-small') {
  const button = el('button', { type: 'button', class: cls ? `btn ${cls}` : 'btn' }, label);
  if (!session.publishing) {
    button.setAttribute('aria-disabled', 'true');
    button.title = 'Publishing is off (see Home)';
  }
  return button;
}

/**
 * Asks, then takes `game` ({ slug, title, creator }) out of the library, `button` showing the work
 * and the other buttons in `group` disabled meanwhile. Resolves to true once the game is gone
 * (also when it was gone already), else false.
 */
export async function removeGame(game, session, button, group) {
  if (!session.publishing) {
    setStatus(['Publishing is off. Remove it from your computer instead: ',
      el('code', {}, `python3 tools/remove_game.py ${game.slug} --yes`)], 'bad');
    return false;
  }
  const title = game.title || game.slug;
  const answer = await confirmAction({
    title: `Remove “${title}”?`,
    text: removeConsequence(session.publishTarget),
    ok: 'Remove',
    check: {
      label: 'Also ban this ROM so it can’t be sent again',
      ok: 'Remove & ban',
      // Pre-filled, as for Reject & ban, so the Bans list says what each ban was.
      field: { label: 'Note for Bans', value: `“${title}” by ${game.creator || 'unknown'}`.slice(0, BAN_REASON_MAX), max: BAN_REASON_MAX },
    },
  });
  if (!answer) return false;
  setStatus(`Removing “${title}”…`, 'busy');
  const body = answer.checked ? { ban: true } : undefined;
  if (answer.checked && answer.value) body.reason = answer.value;
  let done;
  try {
    done = await whileBusy(button, 'Removing…', group, () => request(`games/${encodeURIComponent(game.slug)}`, { method: 'DELETE', body }));
  } catch (err) {
    if (err.code !== 'unknown_game') {
      setStatus(`Couldn’t remove: ${err.message}`, 'bad');
      return false;
    }
    // Not in the repository any more (removed already, or the deployed copy is behind): gone either way.
    done = null;
  }
  markRemoved(game.slug);
  forgetLibrary();
  if (!done) setStatus(`“${title}” isn’t in the library any more.`, 'ok');
  else if (answer.checked && !done.banned) setStatus(`Removed “${title}”, but couldn’t ban its ROM.`, 'bad');
  else {
    const what = done.banned ? `Removed and banned “${title}”.` : `Removed “${title}”.`;
    setStatus(session.publishTarget === 'github' ? `${what} It leaves the library in about a minute.` : `${what} Commit and push it yourself.`, 'ok');
  }
  return true;
}

function head(text) {
  return el('header', { class: 'view-head' }, el('div', {}, el('h1', {}, 'Library'), text ? el('p', { class: 'lede' }, text) : null));
}

const EMPTY = () => lcdState('Empty', 'Games you publish show up here.');

function gameCard(game, i, session, list) {
  // The URL name is the link: it says where the public page is and opens it.
  const page = el('a', { class: 'library-link', href: publicGameUrl(game.slug), target: '_blank', rel: 'noopener' },
    el('code', {}, game.slug), el('span', { 'aria-hidden': 'true' }, '↗'), el('span', { class: 'visually-hidden' }, ' (public page, new tab)'));
  const remove = removeButton(session);
  const item = el('li', { class: 'shelf-item' },
    cartridge(game, { cls: 'cart-preview', eager: i < 4 }),
    el('div', { class: 'shelf-meta library-meta' }, page, remove));
  remove.addEventListener('click', async () => {
    if (!(await removeGame(game, session, remove, item))) return;
    item.remove();
    if (!list.children.length) showView(head(''), EMPTY());
  });
  return item;
}

export async function showLibrary(session) {
  const live = startView(head('Loading…'),
    el('ul', { class: 'shelf', 'aria-hidden': 'true' }, ...Array.from({ length: SKELETON_CARDS }, () =>
      el('li', { class: 'shelf-item' }, blankCartridge(), el('p', { class: 'shelf-meta' }, bar('10em'))))));
  const library = await loadLibrary();
  if (!live()) return;
  if (!library.ok) {
    showView(head(''), failureState({ code: 'http', message: 'Couldn’t load the live library (games.json).' }, () => showLibrary(session)));
    return;
  }
  const games = [...library.bySlug.values()];
  if (!games.length) {
    showView(head(''), EMPTY());
    return;
  }
  const list = el('ul', { class: 'shelf' });
  list.append(...games.map((g, i) => gameCard(g, i, session, list)));
  showView(head('Live now, newest first.'), list);
}
