// The desk's decisions: the public-address (URL name) field and the sticky decision bar with
// Approve & publish, Reject and Reject & ban. What they do matches tools/review.py: publishing
// adds the game exactly as `review.py approve` does, rejecting deletes the submission, banning
// first stops the same ROM coming back (then a failed delete still keeps it out).
import { el } from '../assets/js/dom.js';
import { ApiFailure, request } from './api.js';
import { markGone } from './gone.js';
import { forgetLibrary, loadLibrary, markPublished } from './library.js';
import { publicGameUrl, publicOrigin, slugify, slugProblem } from './slug.js';
import { confirmAction, localDay, setStatus, whileBusy } from './ui.js';

const BAN_REASON_MAX = 200; // as the worker's BAN_REASON_MAX

const host = () => new URL(publicOrigin()).host;

/**
 * What publishing does, for the confirm dialog, from where the server says it publishes
 * (session.publishTarget): 'github' (a commit; Cloudflare redeploys) or 'site-folder' (serve.py
 * writes the files). Said once, in the dialog, not under the button.
 */
function publishConsequence(target, address) {
  return target === 'github'
    ? `It goes live at ${address} in a minute or two.`
    : `It’s added to this server’s site folder at ${address}. Commit and push it yourself.`;
}

/**
 * The URL name, with problems explained in place: a bad shape, or a name the live library already
 * uses. Left empty it is made from the title, which the placeholder shows.
 */
export function urlNameField(rec) {
  const auto = slugify(rec.title || '');
  const input = el('input', {
    type: 'text', id: 'slug', name: 'slug', maxlength: '60', spellcheck: 'false', autocomplete: 'off', autocapitalize: 'off',
    placeholder: auto, 'aria-describedby': 'slug-status',
  });
  const status = el('p', { class: 'url-status', id: 'slug-status', 'aria-live': 'polite' });
  const field = el('div', { class: 'field url-field', id: 'field-slug' },
    el('label', { for: 'slug' }, 'URL name'),
    // The fixed start of the address sits in the box, so the box reads as the whole address.
    el('div', { class: 'url-input' }, el('span', { class: 'url-prefix', 'aria-hidden': 'true' }, el('span', {}, `${host()}/game.html?g=`)), input),
    status);
  let library = null;
  let forced = ''; // a problem the server reported, shown until the name changes

  const current = () => input.value.trim() || auto;
  function problem() {
    const slug = current();
    if (forced) return forced;
    if (!slug) return 'The title has no letters or digits to make one from. Type one.';
    const shape = slugProblem(slug);
    if (shape) return shape;
    const taken = library && library.bySlug.get(slug);
    return taken ? `“${taken.title}” already uses it. Try ${slug}-2.` : null;
  }
  function render() {
    const text = problem();
    status.replaceChildren(text
      ? el('span', { class: 'url-bad' }, el('span', { 'aria-hidden': 'true' }, '✗ '), text)
      : el('span', { class: 'url-ok' }, el('span', { 'aria-hidden': 'true' }, '✓ '), library ? 'Available' : 'Looks right'));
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
  if (err.status === 500) return 'Publishing stopped partway. It’s safe to try again: a game is never added twice.';
  return `Couldn’t publish: ${err.message}`;
}

/**
 * The sticky bar: Reject and Reject & ban on the left, Approve & publish on the right. Each button
 * is its own label; what it does is said once, in its confirm dialog, and its key is in the "?"
 * list (and the tooltip). `onDecided(message)` runs after a decision went through (the desk then
 * moves on). Returns { node, approve, reject, ban } so the desk can bind the shortcuts.
 */
export function decisionBar(rec, session, slugField, onDecided) {
  const id = encodeURIComponent(rec.id);
  const title = rec.title || 'Untitled';
  const button = (label, key, cls) => el('button', { type: 'button', class: `btn ${cls}`, 'aria-keyshortcuts': key, title: `${label} (${key})` }, label);
  const approveBtn = button('Approve & publish', 'A', 'btn-primary btn-approve');
  const rejectBtn = button('Reject', 'R', 'btn-reject');
  const banBtn = button('Reject & ban', 'B', 'btn-danger btn-ban');
  if (!session.publishing) {
    approveBtn.setAttribute('aria-disabled', 'true');
    approveBtn.title = 'Publishing is off (see Home)';
  }
  const bar = el('div', { class: 'decide', role: 'region', 'aria-label': 'Decision' },
    el('div', { class: 'decide-inner' }, rejectBtn, banBtn, approveBtn));

  async function approve() {
    if (!session.publishing) {
      setStatus(['Publishing is off. Approve it from your computer instead: ',
        el('code', {}, `python3 tools/review.py approve ${rec.id}`)], 'bad');
      return;
    }
    const problem = slugField.problem();
    if (problem) {
      slugField.focus();
      setStatus(`Check the URL name: ${problem}`, 'bad');
      return;
    }
    const address = publicGameUrl(slugField.current()).replace(/^https?:\/\//, '');
    const ok = await confirmAction({ title: `Publish “${title}”?`, text: publishConsequence(session.publishTarget, address), ok: 'Publish', tone: 'primary' });
    if (!ok) return;
    setStatus(`Publishing “${title}”…`, 'busy');
    const body = { addedAt: localDay() };
    if (slugField.chosen()) body.slug = slugField.chosen();
    try {
      const done = await whileBusy(approveBtn, 'Publishing…', bar, () => request(`submissions/${id}/publish`, { method: 'POST', body }));
      markGone('submissions', rec.id);
      markPublished(done.slug);
      forgetLibrary();
      const live = el('a', { href: publicGameUrl(done.slug), target: '_blank', rel: 'noopener' }, `“${title}”`);
      onDecided(done.alreadyPublished
        ? [live, ' was already published, so it left the queue.']
        : ['Published ', live, session.publishTarget === 'github' ? '. It goes live in a minute or two.' : ' to the site folder.']);
    } catch (err) {
      if (err instanceof ApiFailure && err.field === 'slug') slugField.reject(err.message);
      setStatus(publishFailureText(err), 'bad');
    }
  }

  async function reject() {
    const ok = await confirmAction({ title: `Reject “${title}”?`, text: 'It’s deleted for good. The creator isn’t told and can send it again.', ok: 'Reject' });
    if (!ok) return;
    setStatus(`Rejecting “${title}”…`, 'busy');
    try {
      await whileBusy(rejectBtn, 'Rejecting…', bar, () => request(`submissions/${id}`, { method: 'DELETE' }));
      markGone('submissions', rec.id);
      onDecided([`Rejected “${title}”.`]);
    } catch (err) {
      setStatus(`Couldn’t reject: ${err.message}`, 'bad');
    }
  }

  async function ban() {
    const answer = await confirmAction({
      title: `Reject and ban “${title}”?`,
      text: 'It’s deleted for good, and this exact ROM can’t be sent again.',
      ok: 'Reject & ban',
      // Pre-filled so the Bans list says what each ban was.
      field: { label: 'Note for Bans', value: `“${title}” by ${(rec.creator && rec.creator.name) || 'unknown'}`.slice(0, BAN_REASON_MAX), max: BAN_REASON_MAX },
    });
    if (!answer) return;
    setStatus(`Rejecting and banning “${title}”…`, 'busy');
    const body = { sha256: rec.rom.sha256 };
    if (answer.value) body.reason = answer.value;
    try {
      await whileBusy(banBtn, 'Banning…', bar, async () => {
        await request('bans', { method: 'POST', body });
        await request(`submissions/${id}`, { method: 'DELETE' });
      });
      markGone('submissions', rec.id);
      onDecided([`Rejected and banned “${title}”.`]);
    } catch (err) {
      setStatus(`Couldn’t finish: ${err.message}`, 'bad');
    }
  }

  approveBtn.addEventListener('click', approve);
  rejectBtn.addEventListener('click', reject);
  banBtn.addEventListener('click', ban);
  return { node: bar, approve, reject, ban };
}
