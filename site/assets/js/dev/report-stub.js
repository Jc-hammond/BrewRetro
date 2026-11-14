// Test-only stand-in for POST api/reports, so every outcome of the game page's report form can
// be seen without a backend. report.js loads it (through devhooks.js) only on localhost or
// 127.0.0.1, when the page has ?stub=report or ?stub=report-<outcome>:
//   report (a 201) | report-invalid_field (&field=details|contactEmail|reason|slug) |
//   report-unknown_game | report-rate_limited | report-queue_full | report-too_large |
//   report-storage_unavailable | report-internal | report-network | report-nonjson | report-404
// Every answer arrives after 700 ms, so the sending state can be seen. The last request is
// kept on window.chromaticReportStubLast for inspection.

const ERRORS = {
  invalid_field: [400, 'This field is not valid.'],
  unknown_game: [404, 'There is no game with that slug.'],
  rate_limited: [429, 'Too many reports from this connection today.'],
  queue_full: [503, 'The report queue is full.'],
  too_large: [413, 'The report is larger than 2 KB.'],
  storage_unavailable: [503, 'Storage is not available.'],
  internal: [500, 'Internal error.'],
};

const json = (status, body) => new Response(JSON.stringify(body), {
  status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
});

export function makeReportFetch(mode) {
  const host = location.hostname;
  if (host !== 'localhost' && host !== '127.0.0.1') return (url, init) => fetch(url, init);
  const outcome = mode === 'report' ? '201' : mode.slice('report-'.length);
  console.warn(`[report] Using the test stub for api/reports: ${outcome}`);

  return async (url, init = {}) => {
    let body = null;
    try { body = JSON.parse(init.body); } catch { body = init.body; }
    window.chromaticReportStubLast = { url: String(url), method: init.method, headers: init.headers, body };
    await new Promise((r) => setTimeout(r, 700));

    if (outcome === 'network') throw new TypeError('Failed to fetch');
    if (outcome === 'nonjson') return new Response('<html><body>Bad gateway</body></html>', { status: 502, headers: { 'Content-Type': 'text/html' } });
    if (outcome === '404') return new Response('Not found', { status: 404, headers: { 'Content-Type': 'text/plain' } });
    if (ERRORS[outcome]) {
      const [status, message] = ERRORS[outcome];
      const field = outcome === 'invalid_field' ? (new URLSearchParams(location.search).get('field') || 'details') : null;
      return json(status, { error: { code: outcome, message, field } });
    }
    const rand = Array.from(crypto.getRandomValues(new Uint8Array(4)), (x) => x.toString(16).padStart(2, '0')).join('');
    return json(201, { id: `${Date.now().toString(36)}-${rand}` });
  };
}
