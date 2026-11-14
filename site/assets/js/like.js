// The game page's counters: the play count and the Like button. A like shows at once, is sent
// to api/likes, takes the server's answer, and is undone with a quiet message if sending fails.
import { el, icon, ICONS } from './dom.js';
import { formatCount } from './format.js';
import { readLikes, rememberLike, sendLike, ZERO } from './stats.js';

/** `statsReady` resolves to the stats map (or null); `say` shows a status message. */
export function playsAndLike(game, statsReady, say) {
  const plays = el('p', { class: 'plays', hidden: true });
  const count = el('span', { class: 'like-count', 'aria-hidden': 'true' });
  const srCount = el('span', { class: 'visually-hidden' });
  const like = el('button', { type: 'button', class: 'btn like', 'aria-pressed': 'false' },
    icon(ICONS.heart), el('span', {}, 'Like'), count, srCount);

  let liked = readLikes().has(game.slug);
  let total = null; // unknown until stats arrive
  let seq = 0; // the newest click wins

  function paint() {
    like.setAttribute('aria-pressed', String(liked));
    const shown = total !== null && total > 0;
    count.textContent = shown ? formatCount(total) : '';
    srCount.textContent = shown ? `, ${total} ${total === 1 ? 'like' : 'likes'}` : '';
  }

  like.addEventListener('click', async () => {
    const before = { liked, total };
    const want = !liked;
    liked = want;
    if (total !== null) total = Math.max(0, total + (want ? 1 : -1));
    rememberLike(game.slug, liked);
    paint();
    const mine = ++seq;
    try {
      const res = await sendLike(game.slug, want);
      if (mine !== seq) return;
      liked = res.liked;
      total = res.likes;
      rememberLike(game.slug, liked);
      paint();
    } catch {
      if (mine !== seq) return;
      ({ liked, total } = before);
      rememberLike(game.slug, liked);
      paint();
      say(want ? 'Your like didn’t save. Try again later.' : 'Couldn’t remove your like. Try again later.');
    }
  });

  statsReady.then((map) => {
    if (!map) return;
    const s = map.get(game.slug) || ZERO;
    if (total === null) total = s.likes;
    if (s.plays > 0) {
      plays.replaceChildren(icon(ICONS.play, { fill: true }), el('strong', {}, formatCount(s.plays)), ` ${s.plays === 1 ? 'play' : 'plays'}`);
      plays.hidden = false;
    }
    paint();
  });

  paint();
  return el('div', { class: 'game-stats' }, like, plays);
}
