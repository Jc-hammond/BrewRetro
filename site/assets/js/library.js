// index.html, the library: every game as a cartridge, with search, tag chips and five sort
// orders. The filters live in the query string (?q=&tag=&sort=) so a view can be shared.
// Play and like counts arrive separately and never hold up the grid.
import { buildCart, fillCartStats } from './cart.js';
import { loadCatalog } from './catalog.js';
import { TAGS } from './contract.js';
import { importDevModule } from './devhooks.js';
import { el } from './dom.js';
import { tagLabel } from './format.js';
import { initPage } from './site.js';
import { loadStats, ZERO } from './stats.js';

initPage();
const statsReady = loadStats();

const SORTS = ['new', 'plays', 'trending', 'likes', 'az'];
const STAT_SORTS = { plays: 'plays', trending: 'plays7d', likes: 'likes' };
const SORT_NAMES = { plays: 'most played', trending: 'trending', likes: 'most liked' };
const MAX_QUERY_LENGTH = 100; // the search box's maxlength
// Late stats re-sort the grid only while the visitor is still at the top of the page.
const RESORT_MAX_SCROLL_Y = 120;

const $ = (sel) => document.querySelector(sel);
const grid = $('#grid');
const searchInput = $('#search');
const sortSelect = $('#sort');
const chipList = $('#chips');
const resultCount = $('#result-count');
const stateBox = $('#state');
const controls = $('#controls');
const resultsBar = $('#results-bar');
const clearBtn = $('#clear-filters');
const applyBtn = $('#apply-order');
const blankCarts = [...grid.children].map((n) => n.cloneNode(true));

const state = { q: '', tag: '', sort: 'new' };
let games = [];
let stats = null; // Map once loaded; null while loading or unavailable
const carts = new Map(); // slug -> { li, statsBox }
const haystacks = new Map(); // slug -> lowercase text that search terms are matched against
const newRank = new Map(); // slug -> position in "new" order, the tie-breaker for every sort

/* ------------------------------------------------------------------ */
/* Query string                                                        */

function readUrl() {
  const sp = new URLSearchParams(location.search);
  state.q = (sp.get('q') || '').slice(0, MAX_QUERY_LENGTH);
  const tag = (sp.get('tag') || '').toLowerCase();
  state.tag = TAGS.includes(tag) ? tag : '';
  const sort = sp.get('sort');
  state.sort = SORTS.includes(sort) ? sort : 'new';
}

function writeUrl() {
  const sp = new URLSearchParams(location.search);
  for (const k of ['q', 'tag', 'sort']) sp.delete(k);
  if (state.q.trim()) sp.set('q', state.q.trim());
  if (state.tag) sp.set('tag', state.tag);
  if (state.sort !== 'new') sp.set('sort', state.sort);
  const qs = sp.toString();
  history.replaceState(null, '', `${location.pathname}${qs ? `?${qs}` : ''}${location.hash}`);
}

/* ------------------------------------------------------------------ */
/* Filtering and sorting                                               */

const isFiltered = () => Boolean(state.q.trim() || state.tag);

function matches(game, terms) {
  if (state.tag && !game.tags.includes(state.tag)) return false;
  const hay = haystacks.get(game.slug);
  return terms.every((t) => hay.includes(t));
}

const byTitle = (a, b) => a.title.localeCompare(b.title, undefined, { sensitivity: 'base', numeric: true });
const byNew = (a, b) => (a.addedAt < b.addedAt ? 1 : a.addedAt > b.addedAt ? -1 : byTitle(a, b));

function sorted(list) {
  const copy = list.slice();
  const key = STAT_SORTS[state.sort];
  if (state.sort === 'az') copy.sort(byTitle);
  else if (key && stats) {
    // Highest first; ties (and games with no numbers) keep the "new" order.
    const v = (g) => (stats.get(g.slug) || ZERO)[key];
    copy.sort((a, b) => v(b) - v(a) || newRank.get(a.slug) - newRank.get(b.slug));
  } else copy.sort((a, b) => newRank.get(a.slug) - newRank.get(b.slug));
  return copy;
}

/* ------------------------------------------------------------------ */
/* Rendering                                                           */

function buildChips() {
  const counts = new Map();
  for (const g of games) for (const t of g.tags) counts.set(t, (counts.get(t) || 0) + 1);
  const chip = (tag, label, count) => {
    const btn = el('button', { type: 'button', class: 'chip', 'data-tag': tag }, label);
    if (count !== null) btn.append(el('span', { class: 'count', 'aria-hidden': 'true' }, String(count)));
    btn.setAttribute('aria-label', count !== null ? `${label}, ${count} ${count === 1 ? 'game' : 'games'}` : label);
    btn.addEventListener('click', () => {
      state.tag = state.tag === tag ? '' : tag;
      update();
    });
    return el('li', {}, btn);
  };
  chipList.replaceChildren(chip('', 'All', null),
    ...TAGS.filter((t) => counts.has(t)).map((t) => chip(t, tagLabel(t), counts.get(t))));
}

/** Show the games that match the current state, in order; `push` writes the state to the URL. */
function update({ push = true } = {}) {
  const terms = state.q.toLowerCase().split(/\s+/).filter(Boolean);
  const visible = sorted(games.filter((g) => matches(g, terms)));

  // Reorder and show/hide the existing cards; they are never rebuilt.
  const frag = document.createDocumentFragment();
  for (const g of visible) frag.append(carts.get(g.slug).li);
  grid.replaceChildren(frag);
  applyBtn.hidden = true;

  for (const btn of chipList.querySelectorAll('.chip')) btn.setAttribute('aria-pressed', String(btn.dataset.tag === state.tag));
  sortSelect.value = state.sort;
  if (searchInput.value !== state.q) searchInput.value = state.q;

  const n = visible.length;
  resultCount.textContent = isFiltered()
    ? `${n} of ${games.length} ${games.length === 1 ? 'game' : 'games'}`
    : `${n} ${n === 1 ? 'game' : 'games'}`;
  clearBtn.hidden = !isFiltered();

  if (n === 0) {
    showState({
      code: 'No match',
      title: 'No games match',
      text: state.tag && state.q.trim()
        ? `Nothing tagged “${tagLabel(state.tag)}” matches “${state.q.trim()}”.`
        : state.tag
          ? `Nothing is tagged “${tagLabel(state.tag)}” yet.`
          : `Nothing matches “${state.q.trim()}”. Try a title, a creator or a tag.`,
      action: { label: 'Clear filters', onClick: clearFilters },
    });
  } else {
    stateBox.hidden = true;
  }
  grid.hidden = n === 0;
  if (push) writeUrl();
}

function clearFilters() {
  state.q = '';
  state.tag = '';
  update();
  searchInput.focus();
}

/** The LCD readout for empty, no-match and error states. */
function showState({ code, title, text, action }) {
  const children = [el('p', { class: 'state-lcd', 'aria-hidden': 'true' }, code), el('h2', {}, title), el('p', {}, text)];
  if (action) {
    const btn = el('button', { type: 'button', class: 'btn btn-primary' }, action.label);
    btn.addEventListener('click', action.onClick);
    children.push(el('div', { class: 'actions' }, btn));
  }
  stateBox.replaceChildren(...children);
  stateBox.hidden = false;
}

/** How many cards fit in the first row of the grid as it is laid out now (2 to 8). */
function firstRowCount() {
  const cols = getComputedStyle(grid).gridTemplateColumns.split(' ').filter(Boolean).length;
  return Math.max(2, Math.min(cols || 4, 8));
}

async function applyStats() {
  const map = await statsReady;
  if (!map || !games.length) return;
  stats = map;
  for (const [slug, cart] of carts) fillCartStats(cart.statsBox, stats.get(slug) || ZERO);
  if (!STAT_SORTS[state.sort]) return;
  // Re-sort once, unless the visitor is already reading the grid: then offer a button.
  const busy = window.scrollY > RESORT_MAX_SCROLL_Y || grid.contains(document.activeElement);
  if (!busy) update({ push: false });
  else {
    applyBtn.textContent = `Sort by ${SORT_NAMES[state.sort]}`;
    applyBtn.hidden = false;
  }
}

/* ------------------------------------------------------------------ */
/* Loading                                                             */

async function loadGames() {
  const list = await loadCatalog();
  // Test-only, on localhost: ?stress=N shows N generated games.
  const stress = new URLSearchParams(location.search).get('stress');
  const dev = stress !== null ? await importDevModule('stats-stub.js') : null;
  return dev ? dev.stressCatalog(list, Math.min(500, Number.parseInt(stress, 10) || 200)) : list;
}

function showLoadError() {
  grid.hidden = true;
  grid.removeAttribute('aria-busy');
  controls.hidden = true;
  resultsBar.hidden = true;
  showState({
    code: 'No signal',
    title: 'The library didn’t load',
    text: 'We couldn’t fetch the game list. Check your connection and try again.',
    action: {
      label: 'Try again',
      onClick: () => {
        controls.hidden = false;
        resultsBar.hidden = false;
        grid.replaceChildren(...blankCarts.map((n) => n.cloneNode(true)));
        grid.hidden = false;
        grid.setAttribute('aria-busy', 'true');
        resultCount.textContent = 'Loading the library…';
        init();
      },
    },
  });
}

async function init() {
  readUrl();
  searchInput.value = state.q;
  sortSelect.value = state.sort;
  stateBox.hidden = true;

  try {
    games = await loadGames();
  } catch (err) {
    console.warn(err);
    showLoadError();
    return;
  }

  grid.removeAttribute('aria-busy');
  if (games.length === 0) {
    grid.hidden = true;
    controls.hidden = true;
    resultCount.textContent = '0 games';
    showState({ code: 'Empty', title: 'No games yet', text: 'The library is empty for now. Check back soon.' });
    return;
  }

  [...games].sort(byNew).forEach((g, i) => newRank.set(g.slug, i));
  // The first row in the initial order loads eagerly with high priority; the rest lazily.
  const eager = new Set(sorted(games).slice(0, firstRowCount()).map((g) => g.slug));
  for (const g of games) {
    carts.set(g.slug, buildCart(g, eager.has(g.slug)));
    haystacks.set(g.slug, [g.title, g.creator.name, g.description, ...g.tags, ...g.tags.map(tagLabel)].join(' ').toLowerCase());
  }
  buildChips();
  update();
  applyStats();
}

searchInput.addEventListener('input', () => {
  state.q = searchInput.value;
  update();
});
$('#search-form').addEventListener('submit', (e) => e.preventDefault());
sortSelect.addEventListener('change', () => {
  state.sort = SORTS.includes(sortSelect.value) ? sortSelect.value : 'new';
  update();
});
clearBtn.addEventListener('click', clearFilters);
applyBtn.addEventListener('click', () => {
  update({ push: false });
  const first = grid.querySelector('a');
  if (first) first.focus();
});

init();
