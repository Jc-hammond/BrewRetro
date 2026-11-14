// Review flags in plain words. The worker (and tools/submission.py) flags a field with a `type`
// and a `note`; the desk names both, and marks the field where it appears on the fact sheet.
import { el } from '../assets/js/dom.js';

const TYPE_WORDS = {
  contact_info: 'Contact details',
  link: 'Suspicious link',
  language: 'Crude language',
  commercial_title: 'Commercial name',
};

/** The field names a flag can point at, as the fact sheet labels them. */
export const FIELD_WORDS = {
  title: 'title',
  description: 'description',
  creatorName: 'creator name',
  creatorUrl: 'creator’s website',
  sourceUrl: 'source code link',
  license: 'license',
  concept: 'concept',
  rom: 'ROM’s built-in title',
};

export const flagWord = (type) => TYPE_WORDS[type] || 'Check this';

/** The fact-sheet row id for a flagged field (sheetList rows use it, the callout links to it). */
export const fieldRowId = (field) => `field-${field}`;

/** The small badge put in front of a flagged value: colour and words, never colour alone. */
export function flagMark(flags) {
  if (!flags || !flags.length) return null;
  return el('span', { class: 'flag-mark' }, el('span', { 'aria-hidden': 'true' }, '⚑ '),
    flags.map((f) => flagWord(f.type)).join(', '));
}

/** Count badge for queue cards: "2 flags" in the warning colour, or a quiet "No flags". */
export function flagCount(count) {
  return count
    ? el('span', { class: 'flag-chip' }, el('span', { 'aria-hidden': 'true' }, '⚑ '), `${count} flag${count === 1 ? '' : 's'} to check`)
    : el('span', { class: 'flag-chip is-clear' }, el('span', { 'aria-hidden': 'true' }, '✓ '), 'No flags');
}
