// Home: "what needs me?" Today's date and the next thing to do, big tiles for the waiting games,
// open reports, feedback to read and bans, today's request meter, and what is switched on, from one
// GET api/admin/overview.
import { el } from '../assets/js/dom.js';
import { loadOverview } from './gone.js';
import { setCounts } from './nav.js';
import { agoWords, bar, failureState, plural, showView, startView } from './ui.js';

const METER_SEGMENTS = 20; // one per 5%
const WARN_AT = 80; // percent: the meter turns to the warning colour, as the 80% alert email

const code = (name) => el('code', {}, name);

/** A big count that links to its tab; the LED is lit when it needs you. */
function tile({ href, n, name, note, attention, cls }) {
  return el('a', { class: `tile ${cls}${attention ? ' is-on' : ''}`, href },
    el('span', { class: 'tile-led', 'aria-hidden': 'true' }),
    el('span', { class: 'tile-lcd', 'aria-hidden': 'true' }, String(n).padStart(2, '0')),
    el('span', { class: 'tile-name' }, el('span', { class: 'visually-hidden' }, `${n} `), name),
    note ? el('span', { class: 'tile-note' }, note) : null);
}

function tiles(o) {
  return el('div', { class: 'tiles' },
    tile({
      href: '#submissions', n: o.pending, cls: 'tile-queue', attention: o.pending > 0,
      name: o.pending === 1 ? 'Game waiting' : 'Games waiting',
      note: o.pending ? `Oldest sent ${agoWords(o.oldestPendingAt)}` : '',
    }),
    tile({ href: '#reports', n: o.reports, cls: 'tile-reports', attention: o.reports > 0, name: o.reports === 1 ? 'Open report' : 'Open reports' }),
    tile({ href: '#feedback', n: o.feedback, cls: 'tile-feedback', attention: o.feedback > 0, name: 'Feedback to read' }),
    tile({ href: '#bans', n: o.bans, cls: 'tile-bans', attention: false, name: o.bans === 1 ? 'Banned ROM' : 'Banned ROMs' }));
}

/** Hours and minutes until 00:00 UTC, when Cloudflare's daily count starts again. */
function untilReset(now = new Date()) {
  const next = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1);
  const min = Math.max(1, Math.round((next - now.getTime()) / 60000));
  return min < 60 ? plural(min, 'minute') : plural(Math.round(min / 60), 'hour');
}

function meter(usage) {
  const known = usage.sampled && Number.isFinite(usage.estimate);
  const pct = known ? Math.min(100, (usage.estimate / usage.limit) * 100) : 0;
  const lit = known ? Math.min(METER_SEGMENTS, Math.ceil(pct / (100 / METER_SEGMENTS))) : 0;
  const segments = el('span', { class: 'meter-segs', 'aria-hidden': 'true' });
  for (let i = 0; i < METER_SEGMENTS; i++) {
    const at = ((i + 1) * 100) / METER_SEGMENTS;
    segments.append(el('i', { class: i < lit ? (at > WARN_AT ? 'is-on is-warn' : 'is-on') : null }));
  }
  const n = (v) => new Intl.NumberFormat().format(v);
  const percent = pct > 0 && pct < 1 ? 'under 1%' : `${Math.round(pct)}%`;
  let reading;
  let note;
  if (known) {
    reading = el('p', { class: 'meter-reading' }, el('strong', {}, `About ${n(usage.estimate)}`), ` of ${n(usage.limit)} (${percent})`);
    note = `Estimated from 1 in 20 requests. The free limit resets in about ${untilReset()} (00:00 UTC).`;
  } else if (usage.sampled) {
    reading = el('p', { class: 'meter-reading' }, el('strong', {}, 'Couldn’t read today’s count'));
    note = 'The database didn’t answer. Try again in a minute.';
  } else {
    reading = el('p', { class: 'meter-reading' }, el('strong', {}, 'Not measured'));
    note = ['Bind a D1 database to the Pages project as ', code('DB'), ' to switch this on.'];
  }
  return el('section', { class: 'panel-box meter-box', 'aria-labelledby': 'meter-h' },
    el('h2', { class: 'box-h', id: 'meter-h' }, 'Requests today'),
    el('div', { class: `meter${pct >= WARN_AT ? ' is-high' : ''}`, role: 'img',
      'aria-label': known ? `About ${percent} of today’s free requests used` : 'Today’s requests are not measured' },
    segments,
    el('span', { class: 'meter-ticks', 'aria-hidden': 'true' }, el('span', {}, '0'), el('span', { style: 'left:50%' }, '50%'),
      el('span', { style: 'left:80%' }, '80%'), el('span', { style: 'left:100%' }, '100%'))),
    reading, el('p', { class: 'box-note' }, ...[note].flat()));
}

/**
 * One switch: an LED (lit when on) and its name, with what it does or how to switch it on. The
 * words "on" and "off" are for screen readers; sighted readers have the LED and the sentence.
 */
function setupRow(on, name, ...text) {
  return el('li', { class: `setup-row${on ? ' is-on' : ''}` },
    el('span', { class: 'setup-led', 'aria-hidden': 'true' }),
    el('span', { class: 'setup-name' }, name, el('span', { class: 'visually-hidden' }, on ? ': on' : ': off')),
    el('span', { class: 'setup-text' }, ...text));
}

// Sign-in is not listed: it is on whenever this page can be seen.
function setup(s) {
  let publishing;
  if (s.publishTarget === 'github') {
    publishing = setupRow(true, 'Publishing', 'Approve & publish commits the game to GitHub; the site updates a minute or two later.');
  } else if (s.publishing) {
    publishing = setupRow(true, 'Publishing', 'Approve & publish writes to this server’s site folder. Commit and push it yourself.');
  } else {
    publishing = setupRow(false, 'Publishing', 'Add the GitHub token and repository name in Cloudflare to switch this on. Until then, approve with ',
      code('tools/review.py'), '.');
  }
  return el('section', { class: 'panel-box setup-box', 'aria-labelledby': 'setup-h' },
    el('h2', { class: 'box-h', id: 'setup-h' }, 'Setup'),
    el('ul', { class: 'setup-list' },
      publishing,
      s.email
        ? setupRow(true, 'Email alerts', 'An email for each new game and report, and when requests reach 50%, 80% and 100%.')
        : setupRow(false, 'Email alerts', 'Add the email settings in Cloudflare to switch these on.')));
}

/**
 * Today's date as the heading, then the one thing to do. The counts are on the tiles just below
 * (and on the tabs), so the heading does not repeat them.
 */
function headline(o) {
  const date = new Date().toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long' });
  let next;
  if (o.pending) next = el('a', { class: 'btn btn-primary btn-go', href: '#review' }, 'Start reviewing', el('span', { 'aria-hidden': 'true' }, '→'));
  else if (o.reports) next = el('a', { class: 'btn btn-primary btn-go', href: '#reports' }, 'Open reports', el('span', { 'aria-hidden': 'true' }, '→'));
  else if (o.feedback) next = el('a', { class: 'btn btn-primary btn-go', href: '#feedback' }, 'Read feedback', el('span', { 'aria-hidden': 'true' }, '→'));
  return el('header', { class: 'home-head' }, el('h1', {}, date),
    next ? el('div', { class: 'actions' }, next) : el('p', { class: 'lede' }, 'All clear. New games, reports and feedback show up here.'));
}

function skeleton() {
  const blankTile = () => el('span', { class: 'tile is-blank', 'aria-hidden': 'true' },
    el('span', { class: 'tile-led' }), el('span', { class: 'tile-lcd' }, '--'), bar('60%'), bar('80%'));
  return [
    el('header', { class: 'home-head' }, bar('60%', 'bar-h1'), bar('11em', 'bar-btn'), el('p', { class: 'visually-hidden' }, 'Loading…')),
    el('div', { class: 'tiles' }, blankTile(), blankTile(), blankTile(), blankTile()),
    el('div', { class: 'home-grid' }, el('div', { class: 'panel-box is-blank' }), el('div', { class: 'panel-box is-blank' })),
  ];
}

export async function showHome() {
  const live = startView(...skeleton());
  let o;
  try {
    o = await loadOverview();
  } catch (err) {
    if (live() && err.status !== 401) showView(el('h1', { class: 'visually-hidden' }, 'Home'), failureState(err, showHome));
    return;
  }
  setCounts({ pending: o.pending, reports: o.reports, feedback: o.feedback });
  if (!live()) return;
  showView(headline(o), tiles(o), el('div', { class: 'home-grid' }, meter(o.usage), setup(o.setup)));
}
