// The sign-in screen: one password field for the admin token. The token goes to POST
// api/admin/session once; the answer is an HttpOnly cookie, so after sign-in nothing on this
// page holds the token (the field is emptied and nothing is stored).
import { ApiFailure, request } from './api.js';
import { setStatus } from './ui.js';

const screen = document.getElementById('signin');
const form = document.getElementById('signin-form');
const input = document.getElementById('token');
const error = document.getElementById('signin-error');
const button = document.getElementById('signin-button');

let onSignedIn = () => {};

function showError(text) {
  error.textContent = text;
  input.setAttribute('aria-invalid', text ? 'true' : 'false');
  form.querySelector('.field').classList.toggle('has-error', Boolean(text));
}

async function submit(e) {
  e.preventDefault();
  if (!input.value) {
    showError('Enter the admin token.');
    input.focus();
    return;
  }
  button.disabled = true;
  button.classList.add('is-sending');
  try {
    const session = await request('session', { method: 'POST', body: { token: input.value }, signIn: true });
    input.value = '';
    showError('');
    onSignedIn(session);
  } catch (err) {
    showError(err instanceof ApiFailure && err.status === 401 ? 'That isn’t the admin token. Check it and try again.' : err.message);
    input.select();
  } finally {
    button.disabled = false;
    button.classList.remove('is-sending');
  }
}

/** `callback(session)` runs after a successful sign-in, with { signedIn, publishing }. */
export function initSignIn(callback) {
  onSignedIn = callback;
  form.addEventListener('submit', submit);
}

/** Show the form; `note` says why (for example, the session ran out). */
export function showSignIn(note = '') {
  screen.hidden = false;
  setStatus(note, note ? 'bad' : '');
  input.focus();
}

export function hideSignIn() {
  screen.hidden = true;
}
