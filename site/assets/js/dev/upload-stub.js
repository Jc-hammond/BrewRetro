// Test-only stand-in for POST api/submissions, so every response path of
// upload.html can be exercised without a backend. upload-submit.js loads it (through
// devhooks.js) only when the page is on localhost or 127.0.0.1 and has ?stub=<code>:
//   201 | too_large | rate_limited | invalid_field (&field=<name>) | invalid_rom |
//   invalid_cover | duplicate | queue_full | storage_unavailable | internal |
//   content_rejected (&field=<name>, or rom for the ROM's built-in title) | rom_banned |
//   network | nonjson | 404 | 405
// The last request is kept on window.chromaticUploadStubLast for inspection.

const ERRORS = {
  too_large: [413, 'The upload is larger than 3 MB.'],
  rate_limited: [429, 'Too many submissions from this connection today.'],
  invalid_field: [400, 'This field is not valid.'],
  invalid_rom: [400, 'The header checksum is wrong.'],
  invalid_cover: [400, 'The cover must be 160x144 pixels.'],
  duplicate: [409, 'This ROM is already in the library or pending review.'],
  queue_full: [503, 'The review queue is full.'],
  storage_unavailable: [503, 'Storage is not available.'],
  internal: [500, 'Internal error.'],
  content_rejected: [400, ''], // worded per field below, as the server does
  rom_banned: [403, 'This ROM was removed from the library and can’t be submitted again.'],
};

// The server's labels, lowercased into "Please choose different wording for the <label>."
const LABELS = { title: 'title', description: 'description', creatorName: 'creator name', license: 'license', concept: 'concept' };

function rejectedMessage(field) {
  if (field === 'rom') return 'This ROM’s built-in title contains language we can’t list.';
  return `Please choose different wording for the ${LABELS[field] || field}.`;
}

const json = (status, body) => new Response(JSON.stringify(body), {
  status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
});

export function makeStubFetch(params) {
  const host = location.hostname;
  if (host !== 'localhost' && host !== '127.0.0.1') return (url, init) => fetch(url, init);
  const code = params.get('stub') || '201';
  console.warn(`[upload] Using the test stub for api/submissions: ${code}`);

  return async (url, init = {}) => {
    const body = init.body;
    const entries = {};
    if (body instanceof FormData) {
      for (const [k, v] of body.entries()) {
        entries[k] = typeof v === 'string' ? v : { name: v.name, type: v.type, size: v.size };
      }
    }
    window.chromaticUploadStubLast = { url: String(url), method: init.method, entries };
    await new Promise((r) => setTimeout(r, 600));

    if (code === 'network') throw new TypeError('Failed to fetch');
    if (code === 'nonjson') return new Response('<html><body>Bad gateway</body></html>', { status: 502, headers: { 'Content-Type': 'text/html' } });
    if (code === '404') return new Response('Not found', { status: 404, headers: { 'Content-Type': 'text/plain' } });
    if (code === '405') return new Response('', { status: 405 });
    if (ERRORS[code]) {
      const [status, message] = ERRORS[code];
      let field = null;
      if (code === 'invalid_field' || code === 'content_rejected') field = params.get('field') || 'title';
      if (code === 'rom_banned') field = 'rom';
      const text = code === 'content_rejected' ? rejectedMessage(field) : message;
      return json(status, { error: { code, message: text, field } });
    }
    const rand = Array.from(crypto.getRandomValues(new Uint8Array(4)), (x) => x.toString(16).padStart(2, '0')).join('');
    return json(201, { id: `${Date.now().toString(36)}-${rand}` });
  };
}
