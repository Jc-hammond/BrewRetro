// The admin page, admin/index.html: sign in, then review submissions, reports and bans. Views
// are chosen by the address's hash so the browser's Back button and links in the owner emails
// work: #submissions, #submission/<id>, #reports, #reports/<id>, #bans.
//   api.js          the admin API (cookie sign-in, JSON errors)
//   signin.js       the sign-in screen
//   submissions.js  the queue and one submission (Play it via player.js, publish, reject, ban)
//   reports.js      open reports; bans.js  banned ROMs
//   ui.js           status line, confirm dialog, shared bits
import { initShell } from '../assets/js/shell.js';
import { request, whenSignedOut } from './api.js';
import { showBans } from './bans.js';
import { showReport, showReports } from './reports.js';
import { hideSignIn, initSignIn, showSignIn } from './signin.js';
import { showSubmission, showSubmissions } from './submissions.js';
import { newViewStatus, setStatus } from './ui.js';

const tabs = document.getElementById('tabs');
const view = document.getElementById('view');
let session = null; // { signedIn, publishing } while signed in

function route() {
  if (!session) return;
  newViewStatus();
  const [name, id] = location.hash.replace(/^#/, '').split('/').map(decodeURIComponent);
  const tab = name === 'submission' || !name ? 'submissions' : name;
  for (const a of tabs.querySelectorAll('a[data-tab]')) {
    if (a.dataset.tab === tab) a.setAttribute('aria-current', 'page');
    else a.removeAttribute('aria-current');
  }
  if (name === 'submission' && id) showSubmission(id, session);
  else if (name === 'reports' && id) showReport(id);
  else if (name === 'reports') showReports();
  else if (name === 'bans') showBans();
  else showSubmissions();
}

function enter(s) {
  session = s;
  hideSignIn();
  tabs.hidden = false;
  route();
}

function leave(note) {
  session = null;
  tabs.hidden = true;
  view.hidden = true;
  view.replaceChildren();
  showSignIn(note);
}

async function signOut() {
  try {
    await request('session', { method: 'DELETE' });
    leave('Signed out.');
  } catch (err) {
    setStatus(`Could not sign out: ${err.message}`, 'bad');
  }
}

/** On load: are we signed in already (the cookie lasts 7 days)? */
async function start() {
  try {
    enter(await request('session', { signIn: true }));
  } catch (err) {
    if (err.status === 401) leave('');
    else if (err.status === 404) setStatus('The admin page is not available at this address. Use the admin address of the site.', 'bad');
    else setStatus(err.message, 'bad');
  }
}

initShell();
initSignIn(enter);
whenSignedOut(() => leave('Your session ended. Sign in again to carry on.'));
document.getElementById('sign-out').addEventListener('click', signOut);
window.addEventListener('hashchange', route);
start();
