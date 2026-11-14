// The review queue: the list of pending submissions, and one submission in full with Play it,
// Approve & publish, Reject and Reject & ban ROM. What the actions do matches tools/review.py:
// publishing adds the game exactly as `review.py approve` does (the server makes it one commit),
// rejecting deletes the submission, and banning first stops the same ROM coming back.
import { el } from '../assets/js/dom.js';
import { colourSupport, formatSize, tagLabel } from '../assets/js/format.js';
import { ApiFailure, coverUrl, request } from './api.js';
import { playInPlayer } from './player.js';
import {
  confirmAction, emptyState, facts, failureState, formatTime, localDay, outLink, setStatus, setStatusAndGo, showLoading,
  showView, whileBusy,
} from './ui.js';

const BAN_REASON_MAX = 200; // as the worker's BAN_REASON_MAX
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

function flagBadge(count) {
  return count
    ? el('span', { class: 'flag-badge' }, plural(count, 'flag'))
    : el('span', { class: 'flag-badge is-clear' }, 'No flags');
}

function row(s) {
  return el('li', {},
    el('a', { class: 'admin-row', href: `#submission/${encodeURIComponent(s.id)}` },
      el('img', { class: 'admin-thumb', src: coverUrl(s.id), alt: '', width: '80', height: '72', loading: 'lazy' }),
      el('span', { class: 'admin-row-main' },
        el('span', { class: 'admin-row-title' }, s.title || 'Untitled'),
        el('span', { class: 'admin-row-meta' }, `by ${s.creatorName || 'unknown'} · ${formatTime(s.receivedAt)} · ${formatSize(s.sizeBytes)}`)),
      flagBadge(s.flags)));
}

export async function showSubmissions() {
  showLoading('the queue');
  let list;
  try {
    ({ submissions: list } = await request('submissions'));
  } catch (err) {
    if (err.status !== 401) showView(failureState(err, showSubmissions));
    return;
  }
  const heading = el('h1', {}, 'Submissions');
  if (!list.length) {
    showView(heading, emptyState('Nothing to review', 'New submissions appear here, oldest first.'));
    return;
  }
  showView(heading, el('p', { class: 'lede' }, `${plural(list.length, 'game')} waiting, oldest first.`),
    el('ul', { class: 'admin-list' }, ...list.map(row)));
}

// ---- one submission ----

const CHECKLIST = [ // as review.py's REVIEW_CHECKLIST
  'Play it: it boots and is a real game.',
  'The cover is appropriate.',
  'The title, description and other text are fine.',
  'The links go where they say.',
  'It is the uploader’s own work (not someone else’s game, characters, music or art).',
];

function flagList(flags) {
  if (!flags.length) return el('p', { class: 'admin-note' }, 'No flags: nothing in the text or links looked unusual.');
  return el('ul', { class: 'flag-list' }, ...flags.map((f) => el('li', {},
    el('span', { class: 'flag-badge' }, f.type), ' in ', el('code', {}, f.field), ': ', f.note)));
}

function coverFigure(id) {
  const src = coverUrl(id);
  return el('figure', { class: 'admin-covers' },
    el('img', { src, alt: 'Cover at its real size, 160 by 144 pixels', width: '160', height: '144' }),
    el('img', { class: 'is-big', src, alt: 'The same cover enlarged three times', width: '480', height: '432' }),
    el('figcaption', {}, 'The cover at 1x and enlarged, pixel for pixel.'));
}

function detailFacts(rec) {
  const creator = rec.creator || {};
  const rom = rec.rom || {};
  return facts([
    ['Title', rec.title],
    ['Creator', creator.url ? el('span', {}, `${creator.name} · `, outLink(creator.url)) : creator.name],
    ['Tags', (rec.tags || []).map(tagLabel).join(', ')],
    ['Description', el('span', { class: 'admin-text' }, rec.description || '')],
    ['Concept', rec.concept ? el('span', { class: 'admin-text' }, rec.concept) : null],
    ['Source', rec.sourceUrl ? outLink(rec.sourceUrl) : null],
    ['License', rec.license],
    ['On a Chromatic', rec.verifiedOnChromatic ? 'The uploader says it was played on one' : 'Not said'],
    ['Contact', el('span', {}, rec.contactEmail || '—', el('span', { class: 'admin-private' }, ' private: never publish'))],
    ['Received', formatTime(rec.receivedAt)],
    ['Id', el('code', {}, rec.id)],
    ['ROM size', formatSize(rom.sizeBytes)],
    ['Header title', rom.headerTitle ? el('code', {}, rom.headerTitle) : '(none)'],
    ['Colour', colourSupport(rom.cgb)],
    ['SHA-256', el('code', { class: 'admin-hash' }, rom.sha256 || '')],
  ]);
}

/** Approve & publish: an optional slug, then the confirm step, then one commit on the server. */
function publishPanel(rec, session, actions) {
  const panel = el('div', { class: 'admin-card' }, el('h2', {}, 'Approve & publish'));
  if (!session.publishing) {
    panel.append(el('p', { class: 'warning' }, 'Publishing isn’t set up on this deployment (GITHUB_TOKEN and GITHUB_REPO). ',
      'You can still review and reject here, and approve with ', el('code', {}, `review.py approve ${rec.id}`), '.'));
    return panel;
  }
  const slug = el('input', { type: 'text', id: 'slug', name: 'slug', maxlength: '48', spellcheck: 'false', autocomplete: 'off',
    placeholder: 'made from the title', 'aria-describedby': 'slug-hint slug-error', pattern: '[a-z0-9]+(-[a-z0-9]+)*' });
  const error = el('p', { class: 'field-error', id: 'slug-error' });
  const field = el('div', { class: 'field' },
    el('label', { for: 'slug' }, 'URL name ', el('span', { class: 'optional' }, '(optional)')),
    el('p', { class: 'hint', id: 'slug-hint' }, 'Leave it empty to use one made from the title, as add_game.py does. Lowercase letters, digits and hyphens.'),
    slug, error);
  const button = el('button', { type: 'button', class: 'btn btn-primary' }, 'Approve & publish');
  const showSlugError = (text) => {
    error.textContent = text;
    slug.setAttribute('aria-invalid', text ? 'true' : 'false');
    field.classList.toggle('has-error', Boolean(text));
  };
  button.addEventListener('click', async () => {
    const chosen = slug.value.trim();
    const where = chosen ? `games/${chosen}/` : 'a URL name made from its title';
    const ok = await confirmAction(`Publish “${rec.title}”?`,
      `It is added to the library as ${where}, in one commit to the repository; the site redeploys by itself a minute or two later. The submission then leaves the queue.`,
      'Publish');
    if (!ok) return;
    showSlugError('');
    setStatus('Publishing: committing the game to the repository…', 'busy');
    const body = { addedAt: localDay() };
    if (chosen) body.slug = chosen;
    try {
      const done = await whileBusy(button, 'Publishing…', actions, () =>
        request(`submissions/${encodeURIComponent(rec.id)}/publish`, { method: 'POST', body }));
      setStatusAndGo(done.alreadyPublished
        ? `“${rec.title}” was already in the library as ${done.slug}; the submission is now cleared from the queue.`
        : `Published “${rec.title}” as ${done.slug}. Cloudflare deploys it in a minute or two.`, '#submissions');
    } catch (err) {
      if (err instanceof ApiFailure && err.field === 'slug') {
        showSlugError(err.message);
        slug.focus();
      }
      setStatus(publishFailureText(err), 'bad');
    }
  });
  panel.append(field, button);
  return panel;
}

function publishFailureText(err) {
  if (err.status === 500) {
    return 'Something went wrong while publishing. It is safe to press Approve & publish again: if the game did go in, that only finishes the clean-up.';
  }
  return `Not published: ${err.message}`;
}

/** Reject, or reject and ban the ROM (ban first, as review.py: then a failed delete still keeps it out). */
function rejectPanel(rec, actions) {
  const reason = el('input', { type: 'text', id: 'ban-reason', maxlength: String(BAN_REASON_MAX), autocomplete: 'off',
    'aria-describedby': 'ban-hint' });
  const reject = el('button', { type: 'button', class: 'btn' }, 'Reject');
  const ban = el('button', { type: 'button', class: 'btn btn-danger' }, 'Reject & ban ROM');
  const id = encodeURIComponent(rec.id);

  reject.addEventListener('click', async () => {
    if (!(await confirmAction(`Reject “${rec.title}”?`, 'The submission is deleted for good. The same ROM can be sent again.', 'Reject'))) return;
    setStatus('Rejecting…', 'busy');
    try {
      await whileBusy(reject, 'Rejecting…', actions, () => request(`submissions/${id}`, { method: 'DELETE' }));
      setStatusAndGo(`Rejected and deleted “${rec.title}”.`, '#submissions');
    } catch (err) {
      setStatus(`Not rejected: ${err.message}`, 'bad');
    }
  });

  ban.addEventListener('click', async () => {
    if (!(await confirmAction(`Reject “${rec.title}” and ban its ROM?`,
      'The submission is deleted for good, and this exact ROM is refused from now on. You can lift the ban under Bans.', 'Reject & ban'))) return;
    setStatus('Banning the ROM and rejecting…', 'busy');
    const body = { sha256: rec.rom.sha256 };
    if (reason.value.trim()) body.reason = reason.value.trim();
    try {
      await whileBusy(ban, 'Banning…', actions, async () => {
        await request('bans', { method: 'POST', body });
        await request(`submissions/${id}`, { method: 'DELETE' });
      });
      setStatusAndGo(`Banned the ROM and deleted “${rec.title}”.`, '#submissions');
    } catch (err) {
      setStatus(`Not finished: ${err.message}`, 'bad');
    }
  });

  return el('div', { class: 'admin-card' }, el('h2', {}, 'Reject'),
    el('div', { class: 'field' },
      el('label', { for: 'ban-reason' }, 'Ban reason ', el('span', { class: 'optional' }, '(optional, only you see it)')),
      el('p', { class: 'hint', id: 'ban-hint' }, 'Kept with the ban when you choose Reject & ban ROM.'),
      reason),
    el('div', { class: 'actions' }, reject, ban));
}

export async function showSubmission(id, session) {
  showLoading('the submission');
  let rec;
  try {
    rec = await request(`submissions/${encodeURIComponent(id)}`);
  } catch (err) {
    if (err.status === 404) showView(el('p', {}, el('a', { href: '#submissions' }, '← All submissions')),
      emptyState('Not in the queue', 'It was approved, rejected or never existed.'));
    else if (err.status !== 401) showView(failureState(err, () => showSubmission(id, session)));
    return;
  }
  const actions = el('div', { class: 'admin-actions' });
  const flags = rec.flags || [];
  const play = el('button', { type: 'button', class: 'btn btn-primary' }, 'Play it');
  const stage = el('div', { class: 'admin-stage' });
  play.addEventListener('click', () => playInPlayer(rec, stage, play));
  actions.append(publishPanel(rec, session, actions), rejectPanel(rec, actions));

  showView(
    el('p', { class: 'crumbs' }, el('a', { href: '#submissions' }, '← All submissions')),
    el('h1', {}, rec.title || 'Untitled'),
    el('div', { class: 'admin-detail' },
      el('div', {},
        el('h2', {}, flags.length ? plural(flags.length, 'flag') : 'Flags'), flagList(flags),
        el('h2', {}, 'Details'), detailFacts(rec)),
      el('div', {},
        coverFigure(rec.id),
        el('div', { class: 'actions' }, play), stage,
        el('h2', {}, 'Before approving, check'),
        el('ul', { class: 'admin-checklist' }, ...CHECKLIST.map((item) => el('li', {}, item))))),
    actions);
}
