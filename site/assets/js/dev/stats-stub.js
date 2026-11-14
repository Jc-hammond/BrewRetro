// Test-only stand-ins, never part of a normal page load. Loaded through devhooks.js, and only
// on localhost / 127.0.0.1 (checked there and again here):
//   ?stub=stats           fake GET api/stats (some games at zero) and a working POST api/likes
//   ?stub=stats-slow      same, but stats arrive after 2.5 s (to test the late re-sort)
//   ?stub=stats-likefail  stats work, every POST api/likes fails with 503
//   ?stub=stats-fail      GET api/stats and POST api/likes both fail with 503
//   index.html?stress=200 the library with 200 generated games (in memory only)

const LOCAL = location.hostname === 'localhost' || location.hostname === '127.0.0.1';

function hash(s) {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return h >>> 0;
}

function fakeStats(slug) {
  const h = hash(slug);
  if (h % 5 === 0) return null; // no activity: absent from the response
  const plays = [3, 41, 999, 1234, 34012, 1250000, 0, 87][h % 8];
  return { plays, plays7d: Math.floor(plays * ((h >>> 8) % 60) / 100), likes: plays ? (h >>> 4) % (Math.min(plays, 500) + 1) : 0 };
}

const json = (status, body) => new Response(JSON.stringify(body), {
  status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
});
const fail = () => json(503, { error: { code: 'stats_unavailable', message: 'Stats are not available.', field: null } });
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

export function makeStatsFetch(mode) {
  if (!LOCAL) return (url, init) => fetch(url, init);
  console.warn(`[stats] Using the test stub: ${mode}`);
  const likes = new Map();
  const liked = new Set();

  return async (url, init = {}) => {
    const path = String(url);
    window.chromaticStatsStubLast = { url: path, method: init.method || 'GET', body: init.body || null };
    if (path.endsWith('api/stats')) {
      await wait(mode === 'stats-slow' ? 2500 : 120);
      if (mode === 'stats-fail') return fail();
      const res = await fetch('games.json');
      const data = await res.json();
      const games = {};
      const slugs = (data.games || []).map((g) => g.slug);
      // the ?stress=N library's generated slugs
      for (const g of data.games || []) for (let i = 0; i < 400; i++) slugs.push(`${g.slug}-x${i}`);
      for (const slug of slugs) {
        const s = fakeStats(slug);
        if (s) games[slug] = { ...s, likes: s.likes + (likes.get(slug) || 0) };
      }
      return json(200, { games, generatedAt: new Date().toISOString() });
    }
    if (path.endsWith('api/likes')) {
      await wait(400);
      if (mode === 'stats-fail' || mode === 'stats-likefail') return fail();
      const body = JSON.parse(init.body);
      const key = `${body.voter}:${body.slug}`;
      const base = (fakeStats(body.slug) || { likes: 0 }).likes;
      if (body.liked && !liked.has(key)) { liked.add(key); likes.set(body.slug, (likes.get(body.slug) || 0) + 1); }
      if (!body.liked && liked.has(key)) { liked.delete(key); likes.set(body.slug, (likes.get(body.slug) || 0) - 1); }
      return json(200, { liked: liked.has(key), likes: base + (likes.get(body.slug) || 0) });
    }
    return fetch(url, init);
  };
}

/** n games built from the real ones, with unique slugs, titles and dates. */
export function stressCatalog(games, n) {
  if (!LOCAL || !games.length) return games;
  const words = ['Pixel', 'Night', 'Turbo', 'Tiny', 'Lunar', 'Signal', 'Crystal', 'Rocket', 'Moss', 'Echo', 'Cobalt', 'Quest'];
  const out = [];
  for (let i = 0; i < n; i++) {
    const base = games[i % games.length];
    const day = String(1 + (i % 28)).padStart(2, '0');
    const month = String(1 + (Math.floor(i / 28) % 11)).padStart(2, '0');
    const title = i < games.length ? base.title : `${words[i % words.length]} ${base.title} ${i}`;
    const slug = i < games.length ? base.slug : `${base.slug}-x${i}`;
    out.push({ ...base, slug, title, addedAt: i < games.length ? base.addedAt : `2026-${month}-${day}`, verifiedOnChromatic: i % 7 === 0 });
  }
  return out;
}
