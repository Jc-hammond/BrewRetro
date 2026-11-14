// What every page (except the self-contained 404.html) sets up: the shell colour and the
// contact links. Also the one contact address.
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

export function initPage() {
  initShell();
  fillContactLinks();
}
