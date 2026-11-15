// The admin page, admin/index.html: a review desk for the owner. Sign in, then views chosen by the
// address's hash, so Back and the links in the owner emails work:
//   #home (default)        what needs you: counts, today's requests, setup    home.js
//   #submissions           the queue as cartridges                            queue.js
//   #review                the oldest waiting game on the desk                queue.js
//   #submission/<id>       the review desk: play, facts, decide              desk.js (+ decide.js, player.js)
//   #reports, #reports/<id> open reports and one in full                      reports.js
//   #bans                  banned ROMs                                        bans.js
//   #library               the live games, and Remove                         games.js
//   #feedback              what visitors said about the site, and Done        feedback.js
// Shared: api.js (the admin API), signin.js (the front door), nav.js (tabs and counts), keys.js
// (shortcuts and the help dialog), ui.js (toast, dialogs, states), library.js (the live catalog),
// cartridge.js, flags.js, slug.js.
import { initShell } from '../assets/js/shell.js';
import { request, whenSignedOut } from './api.js';
import { showBans } from './bans.js';
import { showSubmission } from './desk.js';
import { showFeedback } from './feedback.js';
import { showLibrary } from './games.js';
import { showHome } from './home.js';
import { initKeys, setViewKeys } from './keys.js';
import { loadCounts, setCurrentTab, showNav } from './nav.js';
import { showOldest, showQueue } from './queue.js';
import { showReport, showReports } from './reports.js';
import { hideSignIn, initSignIn, showSignIn } from './signin.js';
import { publicOrigin } from './slug.js';
import { clearView, failureState, lcdState, newViewStatus, setStatus, showView } from './ui.js';

let session = null; // { signedIn, publishing, publishTarget } while signed in

const TAB_OF = {
  submission: 'submissions', review: 'submissions', submissions: 'submissions', reports: 'reports', bans: 'bans', library: 'library',
  feedback: 'feedback',
};

function route() {
  if (!session) return;
  newViewStatus();
  setViewKeys({});
  const [name, id] = location.hash.replace(/^#/, '').split('/').map(decodeURIComponent);
  setCurrentTab(TAB_OF[name] || 'home');
  if (name === 'submission' && id) showSubmission(id, session);
  else if (name === 'review') showOldest();
  else if (name === 'submissions') showQueue();
  else if (name === 'reports' && id) showReport(id, session);
  else if (name === 'reports') showReports();
  else if (name === 'bans') showBans();
  else if (name === 'library') showLibrary(session);
  else if (name === 'feedback') showFeedback();
  else showHome();
}

function enter(s) {
  session = s;
  hideSignIn();
  showNav(true);
  route();
  if (TAB_OF[location.hash.slice(1).split('/')[0]]) loadCounts();
}

function leave(why) {
  session = null;
  showNav(false);
  clearView();
  setStatus('');
  showSignIn(why);
}

async function signOut() {
  try {
    await request('session', { method: 'DELETE' });
    leave('Signed out.');
  } catch (err) {
    setStatus(`Couldn’t sign out: ${err.message}`, 'bad');
  }
}

/** On load: are we signed in already (the cookie lasts 7 days)? */
async function start() {
  try {
    enter(await request('session', { signIn: true }));
  } catch (err) {
    if (err.status === 401) {
      leave('');
      return;
    }
    const unavailable = err.status === 404
      ? lcdState('Wrong address', 'The admin page is at admin.playbrewretro.com.')
      : failureState(err, start);
    showView(unavailable);
  }
}

initShell();
initSignIn(enter);
initKeys(() => session !== null);
whenSignedOut(() => leave('Your session ended. Sign in to carry on where you were.'));
document.getElementById('sign-out').addEventListener('click', signOut);
document.getElementById('public-link').href = `${publicOrigin()}/`;
window.addEventListener('hashchange', route);
start();
