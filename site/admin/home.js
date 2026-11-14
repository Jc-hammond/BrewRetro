// Home: "what needs me?" Big tiles for the waiting games, open reports and bans, today's request
// meter, and the setup checklist, from one GET api/admin/overview.
import { el } from '../assets/js/dom.js';
import { request } from './api.js';
import { setCounts } from './nav.js';
import { bar, failureState, plural, showView, sinceWords, startView } from './ui.js';

const METER_SEGMENTS = 20; // one per 5%
const WARN_AT = 80; // percent: the meter turns to the warning colour, as the 80% alert email

const code = (name) => el('code', {}, name);

function tile({ href, n, name, note, attention, cls }) {
  return el('a', { class: `tile ${cls}${attention ? ' is-on' : ''}`, href },
    el('span', { class: 'tile-led', 'aria-hidden': 'true' }),
    el('span', { class: 'tile-lcd', 'aria-hidden': 'true' }, String(n).padStart(2, '0')),
    el('span', { class: 'tile-name' }, el('span', { class: 'visually-hidden' }, `${n} `), name),
    el('span', { class: 'tile-note' }, note));
}

function tiles(o) {
  return el('div', { class: 'tiles' },
    tile({
      href: '#submissions', n: o.pending, cls: 'tile-queue', attention: o.pending > 0,
      name: o.pending === 1 ? 'Game waiting' : 'Games waiting',
      note: o.pending ? `Oldest has waited ${sinceWords(o.oldestPendingAt)}` : 'Nothing to review',
    }),
    tile({
      href: '#reports', n: o.reports, cls: 'tile-reports', attention: o.reports > 0,
      name: o.reports === 1 ? 'Report open' : 'Reports open',
      note: o.reports ? 'About games already live' : 'No complaints',
    }),
    tile({
      href: '#bans', n: o.bans, cls: 'tile-bans', attention: false,
      name: o.bans === 1 ? 'ROM banned' : 'ROMs banned',
      note: 'Refused if uploaded again',
    }));
}

/** Hours and minutes until 00:00 UTC, when Cloudflare's daily count starts again. */
function untilReset(now = new Date()) {
  const next = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1);
  const min = Math.max(1, Math.round((next - now.getTime()) / 60000));
  return min < 60 ? plural(min, 'minute') : plural(Math.round(min / 60), 'hour');
}

function meter(usage, emailOn) {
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
    note = `An estimate (1 request in 20 is counted). Cloudflare’s free plan allows ${n(usage.limit)} a day; it resets at 00:00 UTC, in about ${untilReset()}.`
      + (emailOn ? ' You are emailed at 50%, 80% and 100%.' : '');
  } else if (usage.sampled) {
    reading = el('p', { class: 'meter-reading' }, el('strong', {}, 'Couldn’t read today’s count'));
    note = 'The database did not answer. Try again in a minute.';
  } else {
    reading = el('p', { class: 'meter-reading' }, el('strong', {}, 'Not measured here'));
    note = ['On Cloudflare the count runs once a D1 database is bound to the Pages project as ', code('DB'), '.'];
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

/** `text`: what it does, or how to turn it on; parts can be nodes (setting names as code). */
function setupRow(on, name, state, ...text) {
  return el('li', { class: `setup-row${on ? ' is-on' : ''}` },
    el('span', { class: 'setup-led', 'aria-hidden': 'true' }),
    el('span', { class: 'setup-name' }, name, ' ', el('span', { class: 'setup-state' }, state)),
    el('span', { class: 'setup-text' }, ...text));
}


function setup(s) {
  let publishing;
  if (s.publishTarget === 'github') {
    publishing = setupRow(true, 'Publishing to GitHub', 'On', 'Approve & publish commits the game to the repository; Cloudflare redeploys the site a minute or two later.');
  } else if (s.publishing) {
    publishing = setupRow(true, 'Publishing', 'On (this computer)', 'Approve & publish writes into the site folder this server serves. Nothing is committed: push it yourself.');
  } else {
    publishing = setupRow(false, 'Publishing to GitHub', 'Off', 'To turn it on, add the secret ', code('GITHUB_TOKEN'), ' and the variable ',
      code('GITHUB_REPO'), ' to the Pages project, then redeploy. Until then, approve with ', code('tools/review.py'), '.');
  }
  return el('section', { class: 'panel-box setup-box', 'aria-labelledby': 'setup-h' },
    el('h2', { class: 'box-h', id: 'setup-h' }, 'Setup'),
    el('ul', { class: 'setup-list' },
      setupRow(true, 'Admin sign-in', 'On', 'You stay signed in on this browser for 7 days. Changing ', code('ADMIN_TOKEN'), ' signs every browser out.'),
      publishing,
      s.email
        ? setupRow(true, 'Email alerts', 'On', 'You get an email for each new game and report, and when requests reach 50%, 80% and 100%.')
        : setupRow(false, 'Email alerts', 'Off', 'To turn them on, set ', code('EMAIL_API_TOKEN'), ', ', code('EMAIL_API_URL'), ', ',
          code('ALERT_EMAIL_TO'), ' and ', code('ALERT_EMAIL_FROM'), ' on the Pages project, then redeploy.')));
}

function headline(o) {
  const date = new Date().toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long' });
  const kicker = el('p', { class: 'label home-kicker' }, date);
  if (!o.pending && !o.reports) {
    return el('header', { class: 'home-head is-clear' }, kicker,
      el('p', { class: 'home-lcd', 'aria-hidden': 'true' }, 'All clear'),
      el('h1', {}, 'Nothing needs you'),
      el('p', { class: 'lede' }, 'No games are waiting and no reports are open. New ones show up here (and in your inbox, if email alerts are on).'));
  }
  const parts = [];
  if (o.pending) parts.push(`${plural(o.pending, 'game')} waiting`);
  if (o.reports) parts.push(`${plural(o.reports, 'report')} open`);
  const title = o.pending
    ? `${o.pending} ${o.pending === 1 ? 'game needs' : 'games need'} you`
    : `${plural(o.reports, 'report')} to look at`;
  const go = o.pending
    ? el('a', { class: 'btn btn-primary btn-go', href: '#review' }, 'Start reviewing', el('span', { 'aria-hidden': 'true' }, '→'))
    : el('a', { class: 'btn btn-primary btn-go', href: '#reports' }, 'Open the reports', el('span', { 'aria-hidden': 'true' }, '→'));
  return el('header', { class: 'home-head' }, kicker, el('h1', {}, title),
    el('p', { class: 'lede' }, `${parts.join(' and ')}.${o.pending ? ' Start with the oldest; each decision takes you to the next.' : ''}`),
    el('div', { class: 'actions' }, go));
}

function skeleton() {
  const blankTile = () => el('span', { class: 'tile is-blank', 'aria-hidden': 'true' },
    el('span', { class: 'tile-led' }), el('span', { class: 'tile-lcd' }, '--'), bar('60%'), bar('80%'));
  return [
    el('header', { class: 'home-head' }, bar('9em'), bar('70%', 'bar-h1'), bar('50%'), el('p', { class: 'visually-hidden' }, 'Loading…')),
    el('div', { class: 'tiles' }, blankTile(), blankTile(), blankTile()),
    el('div', { class: 'home-grid' }, el('div', { class: 'panel-box is-blank' }), el('div', { class: 'panel-box is-blank' })),
  ];
}

export async function showHome() {
  const live = startView(...skeleton());
  let o;
  try {
    o = await request('overview');
  } catch (err) {
    if (live() && err.status !== 401) showView(el('h1', { class: 'visually-hidden' }, 'Home'), failureState(err, showHome));
    return;
  }
  setCounts({ pending: o.pending, reports: o.reports });
  if (!live()) return;
  showView(headline(o), tiles(o), el('div', { class: 'home-grid' }, meter(o.usage, o.setup.email), setup(o.setup)));
}
