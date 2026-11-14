// The admin API as this page calls it: same origin, so the browser sends the HttpOnly sign-in
// cookie (the page never sees it) and, on changes, the Origin header the worker checks.
// Errors arrive as { error: { code, message, field } } and are thrown as ApiFailure.

const BASE = '../api/admin/';

export class ApiFailure extends Error {
  constructor(status, code, message, field = null) {
    super(message);
    this.status = status;
    this.code = code;
    this.field = field;
  }
}

let onSignedOut = () => {};

/** Called whenever the server says the session is gone (401), so the page can ask again. */
export function whenSignedOut(fn) {
  onSignedOut = fn;
}

async function failureOf(res) {
  try {
    const { error } = await res.json();
    if (error && typeof error.message === 'string') return new ApiFailure(res.status, error.code, error.message, error.field);
  } catch { /* not our JSON: a proxy or an outage */ }
  return new ApiFailure(res.status, 'http', `The server answered ${res.status}. Try again in a moment.`);
}

/**
 * `path` under /api/admin/. `body` is sent as JSON; `as` is 'json' or 'arrayBuffer'.
 * `signIn` keeps a 401 from counting as "signed out" (it is the sign-in form's own answer).
 */
export async function request(path, { method = 'GET', body, as = 'json', signIn = false } = {}) {
  const init = { method, credentials: 'same-origin', headers: {} };
  if (body !== undefined) {
    init.headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  let res;
  try {
    res = await fetch(BASE + path, init);
  } catch {
    throw new ApiFailure(0, 'network', 'Can’t reach the server. Check your connection and try again.');
  }
  if (!res.ok) {
    const failure = await failureOf(res);
    if (res.status === 401 && !signIn) onSignedOut();
    throw failure;
  }
  return as === 'arrayBuffer' ? res.arrayBuffer() : res.json();
}

/** Where an <img> can load a submission's cover (the cookie goes with it). */
export const coverUrl = (id) => `${BASE}submissions/${encodeURIComponent(id)}/cover`;
