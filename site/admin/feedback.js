// Feedback about the site itself, from the Feedback button in the public pages' footer: every
// piece waiting, oldest first, each whole on its own card (the topics as tags, the words, when,
// the page and browser if the sender included them, their email as a reply link) with Done,
// which deletes it as `review.py feedback-done` does. A problem with one game is a report
// instead (reports.js).
import { el } from '../assets/js/dom.js';
import { request } from './api.js';
import { markGone, withoutGone } from './gone.js';
import { setCounts } from './nav.js';
import { publicOrigin } from './slug.js';
import { bar, confirmAction, failureState, lcdState, setStatus, sheetList, showView, startView, timeAgo, whileBusy } from './ui.js';

// The topics as the public form's chips say them.
const KINDS = { bug: 'Bug', feature: 'Feature request', game: 'Game won’t run', other: 'Something else' };

/** "Chrome 131 on Android" from a browser's description of itself, or null when it is unclear. */
export function browserSummary(ua) {
  if (typeof ua !== 'string' || !ua) return null;
  const os = [[/iPhone/, 'iPhone'], [/iPad/, 'iPad'], [/Android/, 'Android'], [/CrOS/, 'ChromeOS'], [/Windows/, 'Windows'],
    [/Macintosh|Mac OS X/, 'Mac'], [/Linux/, 'Linux']].find(([re]) => re.test(ua));
  // Most specific first: Edge, Opera and Samsung's browser also say Chrome, and Chrome says Safari.
  const browsers = [[/Edg(?:A|iOS)?\/(\d+)/, 'Edge'], [/OPR\/(\d+)/, 'Opera'], [/SamsungBrowser\/(\d+)/, 'Samsung Internet'],
    [/(?:Firefox|FxiOS)\/(\d+)/, 'Firefox'], [/(?:CriOS|Chrome)\/(\d+)/, 'Chrome'], [/Version\/(\d+)[^ ]* (?:Mobile\/\S+ )?Safari\//, 'Safari']];
  let browser = null;
  for (const [re, name] of browsers) {
    const m = re.exec(ua);
    if (m) {
      browser = `${name} ${m[1]}`;
      break;
    }
  }
  return [browser, os && os[1]].filter(Boolean).join(' on ') || null;
}

function head(text) {
  return el('header', { class: 'view-head' }, el('div', {}, el('h1', {}, 'Feedback'), text ? el('p', { class: 'lede' }, text) : null));
}

const kindTag = (k) => el('span', { class: 'reason' }, KINDS[k] || String(k));

/** The page it was sent from, on the public site, in a new tab. */
function pageLink(page) {
  return el('a', { href: `${publicOrigin()}${page}`, target: '_blank', rel: 'noopener noreferrer', class: 'out-link' },
    page, el('span', { class: 'visually-hidden' }, ' (new tab)'));
}

/** The short name of the browser, with its whole description a click away. */
function browserCell(ua) {
  return el('details', { class: 'fine-print feedback-ua' },
    el('summary', {}, browserSummary(ua) || 'Browser'), el('code', { class: 'hash-text' }, ua));
}

function screenText(c) {
  const size = c.viewport ? c.viewport.replace('x', ' × ') : '';
  const where = c.standalone === true ? 'installed app' : c.standalone === false ? 'in the browser' : '';
  return [size, where].filter(Boolean).join(', ');
}

/** A reply to the sender: their address as a mailto link, the subject filled in. */
function replyLink(email) {
  const to = encodeURIComponent(email).replace('%40', '@');
  return el('a', { href: `mailto:${to}?subject=${encodeURIComponent('Your Brew Retro feedback')}` }, email);
}

function feedbackCard(item, onDone) {
  const kinds = Array.isArray(item.kinds) ? item.kinds : [];
  const c = item.context !== null && typeof item.context === 'object' ? item.context : null;
  const done = el('button', { type: 'button', class: 'btn btn-small feedback-done' }, 'Done');
  const rows = c
    ? [['Page', c.page ? pageLink(c.page) : null], ['Browser', c.userAgent ? browserCell(c.userAgent) : null], ['Screen', screenText(c)]]
    : [['Page, browser', el('span', { class: 'none' }, 'Not included')]];
  rows.push(['Email', item.contactEmail ? replyLink(item.contactEmail) : null]);
  const card = el('li', { class: 'feedback-card' },
    el('p', { class: 'feedback-top' }, ...kinds.map(kindTag), timeAgo(item.receivedAt, 'Sent')),
    el('blockquote', { class: 'report-details long-text' }, item.details || ''),
    sheetList(rows),
    el('div', { class: 'actions' }, done));
  done.addEventListener('click', async () => {
    const ok = await confirmAction({ title: 'Done with this feedback?', text: 'It’s deleted for good.', ok: 'Done', tone: 'primary' });
    if (!ok) return;
    try {
      await whileBusy(done, 'Deleting…', card, () => request(`feedback/${encodeURIComponent(item.id)}`, { method: 'DELETE' }));
      markGone('feedback', item.id);
      setStatus('Done. The feedback is deleted.', 'ok');
      onDone(card);
    } catch (err) {
      setStatus(`Couldn’t delete: ${err.message}`, 'bad');
    }
  });
  return card;
}

const allClear = () => lcdState('All clear', 'When someone presses Feedback on the public site, it shows up here.');

export async function showFeedback() {
  const live = startView(head('Loading…'), el('ul', { class: 'feedback-list', 'aria-hidden': 'true' },
    ...[0, 1].map(() => el('li', { class: 'feedback-card is-blank' }, bar('30%'), bar('90%'), bar('70%')))));
  let feedback;
  try {
    ({ feedback } = await request('feedback'));
  } catch (err) {
    if (live() && err.status !== 401) showView(head(''), failureState(err, showFeedback));
    return;
  }
  if (!live()) return;
  feedback = withoutGone('feedback', feedback); // the server may still list one deleted a moment ago
  setCounts({ feedback: feedback.length });
  if (!feedback.length) {
    showView(head(''), allClear());
    return;
  }
  const list = el('ul', { class: 'feedback-list' });
  // A card that is done goes without asking the server for the rest again; focus moves to the
  // next card's Done (or the one before, or the heading) so the keyboard stays in the list.
  const onDone = (card) => {
    const next = card.nextElementSibling || card.previousElementSibling;
    card.remove();
    setCounts({ feedback: list.children.length });
    if (next) next.querySelector('.feedback-done').focus();
    else showView(head(''), allClear());
  };
  list.append(...feedback.map((item) => feedbackCard(item, onDone)));
  showView(head('About the site itself, oldest first.'), list);
}
