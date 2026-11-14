// The desk's decisions: the public-address (URL name) field and the sticky decision bar with
// Approve & publish, Reject and Reject & ban. What they do matches tools/review.py: publishing
// adds the game exactly as `review.py approve` does, rejecting deletes the submission, banning
// first stops the same ROM coming back (then a failed delete still keeps it out).
import { el } from '../assets/js/dom.js';
import { ApiFailure, request } from './api.js';
import { forgetLibrary, loadLibrary } from './library.js';
import { publicGameUrl, publicOrigin, slugify, slugProblem } from './slug.js';
import { confirmAction, localDay, setStatus, whileBusy } from './ui.js';

const BAN_REASON_MAX = 200; // as the worker's BAN_REASON_MAX

const host = () => new URL(publicOrigin()).host;

/**
 * Wording for Approve & publish, from where the server says it publishes (session.publishTarget):
 * 'github' (a commit; Cloudflare redeploys), 'site-folder' (serve.py writes the files), or off.
 */
function publishWords(target, url) {
  if (target === 'github') {
    return {
      line: `Goes live on ${host()} in a minute or two`,
      confirm: `It is committed to GitHub and goes live at ${url} when Cloudflare redeploys, a minute or two from now. The submission then leaves the queue.`,
      done: 'live in a minute or two',
    };
  }
  if (target === 'site-folder') {
    return {
      line: 'Writes it into this server’s site folder; nothing is committed',
      confirm: `It is written into the site folder this server serves (games.json and its games/ folder), as add_game.py does, at ${url}. Nothing is committed or pushed: do that yourself. The submission then leaves the queue.`,
      done: 'in the local site folder',
    };
  }
  return { line: 'Publishing isn’t set up: see Setup on Home', confirm: '', done: '' };
}

/**
 * The URL name, with the public address it makes shown live and problems explained in place:
 * a bad shape, or a name the live library already uses. Empty means "made from the title".
 */
export function urlNameField(rec) {
  const auto = slugify(rec.title || '');
  const input = el('input', {
    type: 'text', id: 'slug', name: 'slug', maxlength: '60', spellcheck: 'false', autocomplete: 'off', autocapitalize: 'off',
    placeholder: auto || 'type one', 'aria-describedby': 'slug-hint slug-status',
  });
  const address = el('a', { class: 'url-address', target: '_blank', rel: 'noopener' });
  const status = el('p', { class: 'url-status', id: 'slug-status', 'aria-live': 'polite' });
  const field = el('div', { class: 'field url-field', id: 'field-slug' },
    el('label', { for: 'slug' }, 'URL name'),
    el('p', { class: 'hint', id: 'slug-hint' }, auto ? 'Made from the title. Type a different one to change the address.' : 'The title has no letters or digits to make one from, so type one.'),
    el('div', { class: 'url-input' }, el('span', { class: 'url-prefix', 'aria-hidden': 'true' }, el('span', {}, `${host()}/game.html?g=`)), input),
    status,
    el('p', { class: 'url-preview' }, 'Public address: ', address));
  let library = null;
  let forced = ''; // a problem the server reported, shown until the name changes

  const current = () => input.value.trim() || auto;
  function problem() {
    const slug = current();
    if (forced) return forced;
    if (!slug) return 'Couldn’t make a URL name from this title; type one.';
    const shape = slugProblem(slug);
    if (shape) return shape;
    const taken = library && library.bySlug.get(slug);
    return taken ? `Already used by “${taken.title}” in the library. Choose another, for example ${slug}-2.` : null;
  }
  function render() {
    const slug = current();
    const href = slug && !slugProblem(slug) ? publicGameUrl(slug) : '';
    address.textContent = href || '—';
    if (href) address.href = href; else address.removeAttribute('href');
    const text = problem();
    status.replaceChildren(text
      ? el('span', { class: 'url-bad' }, el('span', { 'aria-hidden': 'true' }, '✗ '), text)
      : el('span', { class: 'url-ok' }, el('span', { 'aria-hidden': 'true' }, '✓ '), library ? 'Free to use.' : 'Looks right.'));
    input.setAttribute('aria-invalid', text ? 'true' : 'false');
    field.classList.toggle('has-error', Boolean(text));
  }
  input.addEventListener('input', () => { forced = ''; render(); });
  render();
  loadLibrary().then((lib) => { library = lib; render(); });

  return {
    node: field,
    focus() { input.focus(); input.select(); },
    problem,
    /** The body's slug: only a name the owner typed (the server makes the same one from the title). */
    chosen: () => input.value.trim() || undefined,
    current,
    reject(text) { forced = text; render(); input.focus(); },
  };
}

function publishFailureText(err) {
  if (err.status === 500) {
    return 'Something went wrong while publishing. It is safe to press Approve & publish again: if the game did go in, that only finishes the clean-up.';
  }
  return `Not published: ${err.message}`;
}

function choice(button, line, lineId) {
  button.setAttribute('aria-describedby', lineId);
  return el('div', { class: 'decide-choice' }, button, el('p', { class: 'decide-line', id: lineId }, line));
}

/**
 * The sticky bar. `onDecided(message)` runs after a decision went through (the desk then moves
 * on). Returns { node, approve, reject, ban } so the desk can bind the shortcuts.
 */
export function decisionBar(rec, session, slugField, onDecided) {
  const id = encodeURIComponent(rec.id);
  const title = rec.title || 'Untitled';
  const words = publishWords(session.publishing ? session.publishTarget : null, '');
  const key = (k) => el('kbd', { class: 'decide-key', 'aria-hidden': 'true' }, k);
  const approveBtn = el('button', { type: 'button', class: 'btn btn-primary btn-approve', 'aria-keyshortcuts': 'A' }, 'Approve & publish', key('A'));
  const rejectBtn = el('button', { type: 'button', class: 'btn', 'aria-keyshortcuts': 'R' }, 'Reject', key('R'));
  const banBtn = el('button', { type: 'button', class: 'btn btn-danger', 'aria-keyshortcuts': 'B' }, 'Reject & ban', key('B'));
  if (!session.publishing) approveBtn.setAttribute('aria-disabled', 'true');
  const bar = el('div', { class: 'decide', role: 'region', 'aria-label': 'Decision' },
    el('div', { class: 'decide-inner' },
      el('div', { class: 'decide-alt' },
        choice(rejectBtn, 'Deletes this submission', 'decide-reject'),
        choice(banBtn, 'Also blocks this exact ROM from being re-uploaded', 'decide-ban')),
      el('div', { class: 'decide-main' }, choice(approveBtn, words.line, 'decide-approve'))));

  async function approve() {
    if (!session.publishing) {
      setStatus(['Publishing isn’t set up on this deployment (see Setup on Home). Approve it from your computer instead: ',
        el('code', {}, `python3 tools/review.py approve ${rec.id}`)], 'bad');
      return;
    }
    const problem = slugField.problem();
    if (problem) {
      slugField.focus();
      setStatus(`Not published yet: ${problem}`, 'bad');
      return;
    }
    const slug = slugField.current();
    const url = publicGameUrl(slug);
    const ok = await confirmAction({ title: `Publish “${title}”?`, text: publishWords(session.publishTarget, url).confirm, ok: 'Publish', tone: 'primary' });
    if (!ok) return;
    setStatus(`Publishing “${title}”…`, 'busy');
    const body = { addedAt: localDay() };
    if (slugField.chosen()) body.slug = slugField.chosen();
    try {
      const done = await whileBusy(approveBtn, 'Publishing…', bar, () => request(`submissions/${id}/publish`, { method: 'POST', body }));
      forgetLibrary();
      const live = el('a', { href: publicGameUrl(done.slug), target: '_blank', rel: 'noopener' }, `${host()}/game.html?g=${done.slug}`);
      onDecided(done.alreadyPublished
        ? ['Already in the library as ', live, '; cleared from the queue.']
        : [`Published “${title}”: `, live, ` (${publishWords(session.publishTarget, '').done}).`]);
    } catch (err) {
      if (err instanceof ApiFailure && err.field === 'slug') slugField.reject(err.message);
      setStatus(publishFailureText(err), 'bad');
    }
  }

  async function reject() {
    const ok = await confirmAction({
      title: `Reject “${title}”?`,
      text: 'The submission is deleted for good. Nobody is told automatically; the contact email is on the desk if you want to say why. The same ROM can be sent again.',
      ok: 'Reject',
    });
    if (!ok) return;
    setStatus(`Rejecting “${title}”…`, 'busy');
    try {
      await whileBusy(rejectBtn, 'Rejecting…', bar, () => request(`submissions/${id}`, { method: 'DELETE' }));
      onDecided([`Rejected “${title}”.`]);
    } catch (err) {
      setStatus(`Not rejected: ${err.message}`, 'bad');
    }
  }

  async function ban() {
    const answer = await confirmAction({
      title: `Reject “${title}” and ban its ROM?`,
      text: 'The submission is deleted for good, and this exact ROM is refused from now on. You can lift the ban under Bans.',
      ok: 'Reject & ban',
      field: {
        label: 'Note for the ban list', hint: 'Only you see it, on the Bans page, so you remember what this was.',
        value: `“${title}” by ${(rec.creator && rec.creator.name) || 'unknown'}`.slice(0, BAN_REASON_MAX), max: BAN_REASON_MAX,
      },
    });
    if (!answer) return;
    setStatus(`Banning the ROM and rejecting “${title}”…`, 'busy');
    const body = { sha256: rec.rom.sha256 };
    if (answer.value) body.reason = answer.value;
    try {
      await whileBusy(banBtn, 'Banning…', bar, async () => {
        await request('bans', { method: 'POST', body });
        await request(`submissions/${id}`, { method: 'DELETE' });
      });
      onDecided([`Rejected “${title}” and banned its ROM.`]);
    } catch (err) {
      setStatus(`Not finished: ${err.message}`, 'bad');
    }
  }

  approveBtn.addEventListener('click', approve);
  rejectBtn.addEventListener('click', reject);
  banBtn.addEventListener('click', ban);
  return { node: bar, approve, reject, ban };
}
