// Test-only stand-in for POST api/feedback, so every outcome of the footer's feedback form can be
// seen without a backend. feedback.js loads it (through devhooks.js) only on localhost or
// 127.0.0.1, when the page has ?stub=feedback or ?stub=feedback-<outcome>:
//   feedback (a 201) | feedback-invalid_field (&field=details|contactEmail|context|kinds) |
//   feedback-rate_limited | feedback-queue_full | feedback-too_large | feedback-storage_unavailable |
//   feedback-internal | feedback-network | feedback-nonjson | feedback-404
// Every answer arrives after 700 ms, so the sending state can be seen. The last request is
// kept on window.chromaticFeedbackStubLast for inspection.

const ERRORS = {
  invalid_field: [400, 'This field is not valid.'],
  rate_limited: [429, 'Too much feedback from this connection today.'],
  queue_full: [503, 'The feedback queue is full.'],
  too_large: [413, 'The feedback is larger than 8 KB.'],
  storage_unavailable: [503, 'Storage is not available.'],
  internal: [500, 'Internal error.'],
};

const json = (status, body) => new Response(JSON.stringify(body), {
  status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
});

export function makeFeedbackFetch(mode) {
  const host = location.hostname;
  if (host !== 'localhost' && host !== '127.0.0.1') return (url, init) => fetch(url, init);
  const outcome = mode === 'feedback' ? '201' : mode.slice('feedback-'.length);
  console.warn(`[feedback] Using the test stub for api/feedback: ${outcome}`);

  return async (url, init = {}) => {
    let body = null;
    try { body = JSON.parse(init.body); } catch { body = init.body; }
    window.chromaticFeedbackStubLast = { url: String(url), method: init.method, headers: init.headers, body };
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
