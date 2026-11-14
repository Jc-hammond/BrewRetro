// The front door: one password field for the admin token, beside a little handheld whose screen
// says what is happening. The token goes to POST api/admin/session once; the answer is an
// HttpOnly cookie, so after sign-in nothing on this page holds the token (the field is emptied
// and nothing is stored).
import { ApiFailure, request } from './api.js';

const screen = document.getElementById('signin');
const form = document.getElementById('signin-form');
const input = document.getElementById('token');
const error = document.getElementById('signin-error');
const button = document.getElementById('signin-button');
const reveal = document.getElementById('token-reveal');
const note = document.getElementById('signin-note');
const lcd = document.getElementById('door-lcd');

let onSignedIn = () => {};

/** The door's screen: 'idle', 'busy', 'bad' or 'ok', with its words. */
function setLcd(state, text) {
  lcd.textContent = text;
  screen.dataset.state = state;
}

function showError(text) {
  error.textContent = text;
  input.setAttribute('aria-invalid', text ? 'true' : 'false');
  form.querySelector('.field').classList.toggle('has-error', Boolean(text));
}

async function submit(e) {
  e.preventDefault();
  note.hidden = true; // why the door was shown no longer matters once someone tries the key
  if (!input.value) {
    showError('Enter the admin token.');
    setLcd('bad', 'No key');
    input.focus();
    return;
  }
  button.disabled = true;
  button.classList.add('is-sending');
  setLcd('busy', 'Checking');
  try {
    const session = await request('session', { method: 'POST', body: { token: input.value }, signIn: true });
    input.value = '';
    input.type = 'password';
    reveal.setAttribute('aria-pressed', 'false');
    showError('');
    setLcd('ok', 'Welcome');
    onSignedIn(session);
  } catch (err) {
    const wrong = err instanceof ApiFailure && err.status === 401;
    showError(wrong ? 'That token didn’t work. Check it and try again.' : err.message);
    setLcd('bad', wrong ? 'Wrong key' : 'No signal');
    input.select();
  } finally {
    button.disabled = false;
    button.classList.remove('is-sending');
  }
}

/** `callback(session)` runs after a successful sign-in, with { signedIn, publishing, publishTarget }. */
export function initSignIn(callback) {
  onSignedIn = callback;
  form.addEventListener('submit', submit);
  // Show the token while typing a long one; it is hidden again after signing in.
  reveal.addEventListener('click', () => {
    const show = input.type === 'password';
    input.type = show ? 'text' : 'password';
    reveal.setAttribute('aria-pressed', String(show));
    input.focus();
  });
}

/** Show the door; `why` says why it is shown again (signed out, or the session ran out). */
export function showSignIn(why = '') {
  screen.hidden = false;
  note.textContent = why;
  note.hidden = !why;
  setLcd('idle', 'Insert key'); // the note says why; the screen is just the door
  input.focus();
}

export function hideSignIn() {
  screen.hidden = true;
}
