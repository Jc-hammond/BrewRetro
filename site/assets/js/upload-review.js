// Step 4's review list: everything that will be sent, in plain words, each with a way back to
// the step where it is changed. Rebuilt each time step 4 is shown.
import { el } from './dom.js';
import { tagLabel } from './format.js';
import { romSummary } from './upload-rom.js';

const list = document.getElementById('review');

function row(term, detail, edit) {
  const editButton = el('button', { type: 'button', class: 'review-edit', 'aria-label': `Change ${term.toLowerCase()}` }, 'Change');
  editButton.addEventListener('click', edit);
  return el('div', { class: 'review-row' }, el('dt', {}, term), el('dd', {}, el('span', { class: 'review-value' }, detail), editButton));
}

/**
 * `rom` and `cover` as kept by their steps, `meta` as built for sending, `updated` the live game
 * it is a new version of (or null), and `edit(step, field)` to go back and change something.
 */
export function renderReview({ rom, cover, meta, updated = null }, edit) {
  const rows = [];
  if (meta.updates) {
    const name = updated ? `${updated.title} by ${updated.creator.name}` : meta.updates;
    rows.push(row('New version of', name, () => edit(3, 'updates')));
  }
  rows.push(
    row('ROM', romSummary(rom), () => edit(1)),
    row('Cover', el('img', { class: 'cover review-cover', src: cover.url, alt: 'The screen you printed', width: '160', height: '144' }), () => edit(2)),
    row('Title', meta.title, () => edit(3, 'title')),
    row('Description', meta.description, () => edit(3, 'description')),
    row('Creator', meta.creatorUrl ? `${meta.creatorName} (${meta.creatorUrl})` : meta.creatorName, () => edit(3, 'creatorName')),
    row('Tags', meta.tags.map(tagLabel).join(', '), () => edit(3, 'tags')),
  );
  if (meta.controls) rows.splice(rows.length - 2, 0, row('How to play', meta.controls, () => edit(3, 'controls')));
  if (meta.sourceUrl) rows.push(row('Source code', meta.sourceUrl, () => edit(3, 'sourceUrl')));
  if (meta.license) rows.push(row('License', meta.license, () => edit(3, 'license')));
  if (meta.concept) rows.push(row('Concept', meta.concept, () => edit(3, 'concept')));
  if (meta.verifiedOnChromatic) rows.push(row('Tested', 'Played on a real Chromatic', () => edit(3, 'verifiedOnChromatic')));
  list.replaceChildren(...rows);
}
