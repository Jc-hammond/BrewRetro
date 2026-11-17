// The header: which tab is current, and the waiting counts beside Queue, Reports and Feedback.
// Any view that learns a count (home, the queue, the desk, reports, feedback) passes it on, so the badges stay
// right without asking the server again.
import { loadOverview } from './gone.js';

const nav = document.getElementById('nav');

/** Marks the tab for `tab` ('home', 'submissions', 'reports', 'bans', 'library', 'feedback') as the current page. */
export function setCurrentTab(tab) {
  for (const a of nav.querySelectorAll('a[data-tab]')) {
    if (a.dataset.tab === tab) a.setAttribute('aria-current', 'page');
    else a.removeAttribute('aria-current');
  }
}

/** `counts`: { pending?, reports?, feedback? }; a zero hides its badge. */
export function setCounts(counts) {
  for (const [name, n] of Object.entries(counts)) {
    const badge = nav.querySelector(`[data-count="${name}"]`);
    if (!badge || !Number.isFinite(n)) continue;
    badge.hidden = n <= 0;
    badge.firstChild.textContent = String(n);
  }
}

/** Fills the badges when the page opens on a view other than Home (which asks for the same). */
export function loadCounts() {
  loadOverview().then(setCounts, () => { /* the badges just stay hidden */ });
}

export function showNav(on) {
  nav.hidden = !on;
  document.getElementById('tools').hidden = !on;
}
