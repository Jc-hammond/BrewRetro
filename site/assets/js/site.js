// What every page (except the self-contained 404.html) sets up: the shell colour, the contact
// links and the footer's Feedback button. Also the one contact address.
import { initShell } from './shell.js';

/** The one contact address for reports, takedowns and submissions. */
export const CONTACT_EMAIL = 'connor@hmndstudios.com';

export function mailto(subject, body) {
  const params = [];
  if (subject) params.push(`subject=${encodeURIComponent(subject)}`);
  if (body) params.push(`body=${encodeURIComponent(body)}`);
  return `mailto:${CONTACT_EMAIL}${params.length ? `?${params.join('&')}` : ''}`;
}

/** <a data-contact data-subject="…"> gets a mailto: href; with data-contact-text, the address as its text. */
function fillContactLinks() {
  for (const a of document.querySelectorAll('a[data-contact]')) {
    a.href = mailto(a.dataset.subject || '');
    if (a.hasAttribute('data-contact-text')) a.textContent = CONTACT_EMAIL;
  }
}

/** Opens the feedback form (feedback.js, loaded on first use) for `opener`, which gets focus back. */
async function openFeedbackFor(opener) {
  try {
    const { openFeedback } = await import('./feedback.js');
    openFeedback(opener);
  } catch (err) {
    console.warn(err);
    // The footer has no status line of its own, so the button says it for a moment.
    const label = opener.lastChild;
    const text = label.textContent;
    label.textContent = 'Didn’t load. Try again';
    setTimeout(() => { label.textContent = text; }, 4000);
  }
}

/**
 * The footer's <button data-feedback> (hidden without script, which the form needs) opens the
 * feedback form. The address #feedback opens it straight away (404.html links there), and the
 * #feedback is taken off again so a reload or a shared link doesn't reopen it.
 */
function initFeedback() {
  const opener = document.querySelector('button[data-feedback]');
  if (!opener) return;
  opener.hidden = false;
  opener.addEventListener('click', () => openFeedbackFor(opener));
  if (location.hash === '#feedback') {
    history.replaceState(history.state, '', `${location.pathname}${location.search}`);
    openFeedbackFor(opener);
  }
}

export function initPage() {
  initShell();
  fillContactLinks();
  initFeedback();
}
