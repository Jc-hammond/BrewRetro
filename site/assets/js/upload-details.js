// The submission's details: the label fields of step 3 (Label) and the email and confirmation
// of step 4 (Send). Inline validation that matches the server's rules, shown when a field is
// left rather than while typing; character counters that appear near the limit; tag chips (up
// to MAX_TAGS); and a draft of the text fields kept in sessionStorage so a reload loses nothing.
// Step 3 starts with "This is a new version of a game already on Brew Retro": ticked, it asks
// which live game (sent as `updates`, its URL name) and fills the empty fields from that game.
import { loadCatalog } from './catalog.js';
import {
  EMAIL_RE, FIELD_LIMITS, HIDDEN_CHARS_RE, LINK_PROTOCOL, MAX_TAGS, TAGS,
} from './contract.js';
import { el, showCount } from './dom.js';
import { tagLabel } from './format.js';
import { session } from './storage.js';

const DRAFT_KEY = 'brew-retro-upload-draft';
const DRAFT_SAVE_DELAY_MS = 250;

const TEXT_FIELDS = ['title', 'description', 'controls', 'creatorName', 'creatorUrl', 'sourceUrl', 'license', 'concept', 'contactEmail'];
const OPTIONAL_TEXT_FIELDS = ['controls', 'creatorUrl', 'sourceUrl', 'license', 'concept'];
// The optional fields inside "More details" (How to play sits with the description).
const MORE_FIELDS = ['creatorUrl', 'sourceUrl', 'license', 'concept'];
const COUNTED = ['title', 'description', 'controls', 'creatorName', 'license', 'concept'];
const MULTILINE = new Set(['description', 'concept']);
const URL_FIELDS = new Set(['creatorUrl', 'sourceUrl']);
// The server's names for the fields its moderation rules check, so the browser says the same.
const RULE_LABELS = {
  title: 'Title',
  description: 'Description',
  controls: 'How to play',
  creatorName: 'Creator name',
  creatorUrl: 'Creator link',
  sourceUrl: 'Source link',
  license: 'License',
  concept: 'Concept',
};
const REQUIRED_MESSAGES = {
  title: 'Give your game a title.',
  description: 'Describe your game in a sentence or two.',
  creatorName: 'Enter the name to show as the creator.',
  contactEmail: 'Enter your email so we can reach you about this submission.',
};
// Control characters (C0, DEL, C1). Newline is allowed in multi-line fields only.
const CONTROL_RE = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/;
const CONTROL_RE_WITH_NL = /[\u0000-\u001f\u007f-\u009f]/;

/** Every field that is validated (and that the server may name in an error), in form order. */
export const FIELDS = ['updates', 'title', 'description', 'controls', 'creatorName', 'tags', 'creatorUrl', 'sourceUrl', 'license', 'concept', 'contactEmail', 'confirmOriginal'];
/** The fields each step asks for. */
export const SEND_FIELDS = ['contactEmail', 'confirmOriginal'];
export const LABEL_FIELDS = FIELDS.filter((name) => !SEND_FIELDS.includes(name));

const $ = (id) => document.getElementById(id);
const form = $('details-form');
const tagList = $('tags');
const more = $('more');
const isUpdateBox = $('isUpdate');
const updatesField = $('updates-field');
const updatesSelect = $('updates');
const updatesStatus = $('updates-status');

let tags = [];
const touched = new Set();
let draftTimer = 0;
let onChange = () => {};
let prefilledTitle = ''; // the last title taken from a ROM, replaced while the visitor keeps it

/** A field's trimmed value; `$(name)` is the field's input, as the ids match the names. */
function value(name) {
  return $(name).value.trim();
}

function isLinkUrl(v) {
  try {
    return new URL(v).protocol === LINK_PROTOCOL;
  } catch {
    return false;
  }
}

/** The validation message for a field, or '' when it is fine. */
function validate(name) {
  if (name === 'tags') return tags.length ? '' : 'Pick at least one tag.';
  if (name === 'updates') {
    if (!isUpdateBox.checked) return '';
    return value('updates') ? '' : 'Pick the game this is a new version of, or untick the box above to send a new game.';
  }
  if (name === 'confirmOriginal') {
    return $(name).checked ? '' : 'Please confirm that you made this game or have the right to share it.';
  }
  if (name === 'verifiedOnChromatic') return '';
  const v = value(name);
  if (!v) return REQUIRED_MESSAGES[name] || '';
  const limit = FIELD_LIMITS[name];
  if (v.length > limit) return `Keep this to ${limit} characters or fewer. It is ${v.length} now.`;
  if ((MULTILINE.has(name) ? CONTROL_RE : CONTROL_RE_WITH_NL).test(v)) {
    return MULTILINE.has(name)
      ? 'Remove the tab or other special characters. Plain text and line breaks are fine.'
      : 'Remove the tab, line break or other special characters.';
  }
  if (URL_FIELDS.has(name)) return isLinkUrl(v) ? '' : `${RULE_LABELS[name]} must be an https:// link.`;
  // The server checks the NFC form, which can merge a letter and its marks into one character.
  if (RULE_LABELS[name] && HIDDEN_CHARS_RE.test(v.normalize('NFC'))) {
    return `${RULE_LABELS[name]} contains invisible or unusual characters. Please retype it.`;
  }
  if (name === 'contactEmail' && !EMAIL_RE.test(v)) return 'Enter an email address like name@example.com.';
  return '';
}

/** Show (or with '' clear) a field's error, marking the field invalid for assistive tech. */
export function showFieldError(name, message) {
  const err = $(`${name}-error`);
  if (err) err.textContent = message;
  const field = form.querySelector(`[data-field="${name}"]`);
  if (field) field.classList.toggle('has-error', Boolean(message));
  const target = name === 'tags' ? $('tags-fieldset') : $(name);
  if (target) {
    if (message) target.setAttribute('aria-invalid', 'true');
    else target.removeAttribute('aria-invalid');
  }
}

function check(name) {
  const msg = validate(name);
  showFieldError(name, msg);
  return msg;
}

/** Check `names`, showing each error. Returns the first invalid field's name, or ''. */
export function validateFields(names = FIELDS) {
  let first = '';
  for (const name of names) {
    if (check(name) && !first) first = name;
    touched.add(name);
  }
  return first;
}

/** The fields among `names` that are not acceptable yet, without showing anything. */
export function invalidFields(names = FIELDS) {
  return names.filter((name) => validate(name));
}

/* ------------------------------------------------------------------ */
/* "A new version of a game already on Brew Retro"                     */

let liveGames = null; // the live catalog, once loaded for the game picker
let picking = null;
let pendingSlug = ''; // a choice from a restored draft, kept until the list has loaded

/** Fill the game picker from the live catalog, by title. Loaded the first time it is needed. */
function loadGamePicker() {
  if (!picking) {
    updatesStatus.textContent = 'Loading the library…';
    picking = loadCatalog().then((games) => {
      liveGames = games;
      const sorted = games.slice().sort((a, b) => a.title.localeCompare(b.title, undefined, { sensitivity: 'base' }));
      updatesSelect.replaceChildren(el('option', { value: '' }, 'Choose a game…'),
        ...sorted.map((g) => el('option', { value: g.slug }, `${g.title} by ${g.creator.name}`)));
      if (pendingSlug && games.some((g) => g.slug === pendingSlug)) updatesSelect.value = pendingSlug;
      pendingSlug = '';
      updatesStatus.textContent = '';
    }).catch(() => {
      picking = null; // try again on the next tick of the box
      updatesStatus.textContent = 'The list of games didn’t load. Check your connection, then untick and tick the box again.';
    });
  }
  return picking;
}

/**
 * An update replaces every detail of the live game with what is sent, so the empty fields start
 * from the live game's own (a title still taken from the ROM counts as empty). Nothing typed is
 * ever overwritten, and "Played on a Chromatic" is left to the person.
 */
function fillFromLiveGame(slug) {
  const game = liveGames && liveGames.find((g) => g.slug === slug);
  if (!game) return;
  const from = {
    title: game.title, description: game.description, controls: game.controls, creatorName: game.creator.name,
    creatorUrl: game.creator.url || '', sourceUrl: game.sourceUrl || '', license: game.license, concept: game.concept,
  };
  let filled = 0;
  for (const [name, v] of Object.entries(from)) {
    const current = $(name).value.trim();
    const offered = name === 'title' && current && current === prefilledTitle;
    if (!v || (current && !offered)) continue;
    $(name).value = String(v).slice(0, FIELD_LIMITS[name]);
    if (name === 'title') prefilledTitle = '';
    if (touched.has(name)) check(name);
    filled++;
  }
  if (!tags.length && game.tags.length) {
    tags = game.tags.slice(0, MAX_TAGS);
    renderTags();
    filled++;
  }
  if (MORE_FIELDS.some((name) => value(name))) more.open = true;
  for (const name of COUNTED) updateCounter(name);
  updatesStatus.textContent = filled
    ? 'The empty details below are filled in from the live game. Change whatever is different in this version.'
    : '';
}

function showUpdateChoice() {
  updatesField.hidden = !isUpdateBox.checked;
  if (isUpdateBox.checked) loadGamePicker();
  else showFieldError('updates', '');
}

function bindUpdateChoice() {
  isUpdateBox.addEventListener('change', () => {
    showUpdateChoice();
    if (isUpdateBox.checked) updatesSelect.focus();
    saveDraft();
    onChange();
  });
  updatesSelect.setAttribute('aria-describedby', 'updates-hint updates-status updates-error');
  updatesSelect.addEventListener('change', () => {
    touched.add('updates');
    check('updates');
    if (value('updates')) fillFromLiveGame(value('updates'));
    saveDraft();
    onChange();
  });
}

/** Whether this is a new version of a live game (for the success screen). */
export function isUpdate() {
  return isUpdateBox.checked && Boolean(value('updates'));
}

/** The live game this updates, as the library lists it, or null. */
export function updatedGame() {
  return (isUpdate() && liveGames && liveGames.find((g) => g.slug === value('updates'))) || null;
}

/** Focus a field, opening "More details" first when it is in there. */
export function focusField(name) {
  const field = form.querySelector(`[data-field="${name}"]`);
  if (field && more.contains(field)) more.open = true;
  const target = name === 'tags' ? tagList.querySelector('button') : $(name);
  if (!target) return;
  target.focus({ preventScroll: true });
  if (field) field.scrollIntoView({ block: 'center' });
}

/** Counters stay out of the way until a field nears its limit. */
function updateCounter(name) {
  const counter = $(`${name}-count`);
  if (!counter) return;
  showCount(counter, $(name).value.length, FIELD_LIMITS[name]);
}

/* ------------------------------------------------------------------ */
/* Tags                                                                */

const pips = [...$('tags-pips').children];

function renderTags() {
  const full = tags.length >= MAX_TAGS;
  for (const b of tagList.querySelectorAll('button')) {
    const on = tags.includes(b.dataset.tag);
    b.setAttribute('aria-pressed', String(on));
    if (!on && full) b.setAttribute('aria-disabled', 'true');
    else b.removeAttribute('aria-disabled');
  }
  pips.forEach((pip, i) => pip.classList.toggle('is-on', i < tags.length));
  $('tags-count').textContent = `${tags.length} of ${MAX_TAGS} picked.`;
}

function toggleTag(tag) {
  const i = tags.indexOf(tag);
  if (i >= 0) {
    tags.splice(i, 1);
  } else if (tags.length >= MAX_TAGS) {
    // A note, not an error: three tags is a valid choice. The full pips give a little shake.
    $('tags-error').textContent = 'You can pick up to three tags. Unselect one to choose another.';
    const box = $('tags-pips');
    box.classList.remove('is-full');
    void box.offsetWidth;
    box.classList.add('is-full');
    return;
  } else {
    tags.push(tag);
  }
  renderTags();
  touched.add('tags');
  check('tags');
  saveDraft();
  onChange();
}

function buildTags() {
  for (const t of TAGS) {
    const b = el('button', { type: 'button', class: 'chip', 'data-tag': t, 'aria-pressed': 'false' }, tagLabel(t));
    b.addEventListener('click', () => toggleTag(t));
    tagList.append(el('li', {}, b));
  }
  renderTags();
}

/* ------------------------------------------------------------------ */
/* Text fields and checkboxes                                          */

function bindFields() {
  for (const name of [...TEXT_FIELDS, 'verifiedOnChromatic', 'confirmOriginal']) {
    const node = $(name);
    const describedBy = [`${name}-hint`, `${name}-count`, `${name}-error`].filter((id) => $(id));
    node.setAttribute('aria-describedby', describedBy.join(' '));
    const isCheck = node.type === 'checkbox';
    node.addEventListener(isCheck ? 'change' : 'input', () => {
      touched.add(name);
      if (COUNTED.includes(name)) updateCounter(name);
      onChange();
      // Clear an error as soon as it is fixed, without nagging while typing.
      const field = form.querySelector(`[data-field="${name}"]`);
      if (isCheck || (field && field.classList.contains('has-error'))) check(name);
      saveDraft();
    });
    if (!isCheck) {
      node.addEventListener('blur', () => {
        if (touched.has(name) || value(name)) check(name);
      });
    }
  }
  for (const name of COUNTED) updateCounter(name);
}

/* ------------------------------------------------------------------ */
/* Draft: the text fields, tags and "verified" survive a reload        */

function saveDraft() {
  clearTimeout(draftTimer);
  draftTimer = setTimeout(() => {
    // `offeredTitle` remembers whether the title is still the one taken from the ROM.
    const draft = {
      fields: {}, tags: tags.slice(), verifiedOnChromatic: $('verifiedOnChromatic').checked, offeredTitle: prefilledTitle,
      updates: isUpdateBox.checked ? value('updates') || pendingSlug : null,
    };
    for (const name of TEXT_FIELDS) draft.fields[name] = $(name).value;
    session.set(DRAFT_KEY, JSON.stringify(draft));
  }, DRAFT_SAVE_DELAY_MS);
}

export function clearDraft() {
  clearTimeout(draftTimer);
  session.remove(DRAFT_KEY);
}

function readDraft() {
  const raw = session.get(DRAFT_KEY);
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

/** Put a saved draft back into the form. Returns true when it had any text in it. */
export function restoreDraft() {
  const draft = readDraft();
  if (!draft || typeof draft !== 'object') return false;
  const fields = draft.fields && typeof draft.fields === 'object' ? draft.fields : {};
  for (const name of TEXT_FIELDS) {
    if (typeof fields[name] === 'string') $(name).value = fields[name].slice(0, FIELD_LIMITS[name]);
  }
  if (Array.isArray(draft.tags)) tags = [...new Set(draft.tags.filter((t) => TAGS.includes(t)))].slice(0, MAX_TAGS);
  $('verifiedOnChromatic').checked = draft.verifiedOnChromatic === true;
  if (typeof draft.offeredTitle === 'string') prefilledTitle = draft.offeredTitle;
  if (typeof draft.updates === 'string') {
    isUpdateBox.checked = true;
    pendingSlug = draft.updates;
    showUpdateChoice();
  }
  // Show restored optional details rather than hiding them behind the closed section.
  if (MORE_FIELDS.some((name) => value(name)) || $('verifiedOnChromatic').checked) more.open = true;
  renderTags();
  for (const name of COUNTED) updateCounter(name);
  return Boolean(draft.fields && Object.values(draft.fields).some((v) => typeof v === 'string' && v.trim()));
}

/* ------------------------------------------------------------------ */

/** What the library card shows, as typed so far. */
export function labelValues() {
  return { title: value('title'), by: value('creatorName'), tags: tags.slice(), verified: $('verifiedOnChromatic').checked };
}

/**
 * Offer a title taken from the ROM. It only fills an empty title, or replaces an earlier offer the
 * visitor has not edited; it is never sent unseen, because step 3 shows it before step 4.
 */
export function offerTitle(title) {
  const current = $('title').value.trim();
  if (current && current !== prefilledTitle) return;
  prefilledTitle = title.slice(0, FIELD_LIMITS.title);
  $('title').value = prefilledTitle;
  updateCounter('title');
  if (touched.has('title')) check('title');
  saveDraft();
  onChange();
}

/** The `meta` part of the submission. Optional fields are left out when empty. */
export function buildMeta() {
  const meta = {
    title: value('title'),
    description: value('description'),
    creatorName: value('creatorName'),
    tags: tags.slice(),
    verifiedOnChromatic: $('verifiedOnChromatic').checked,
    contactEmail: value('contactEmail'),
    confirmOriginal: $('confirmOriginal').checked,
  };
  for (const name of OPTIONAL_TEXT_FIELDS) {
    const v = value(name);
    if (v) meta[name] = v;
  }
  if (isUpdate()) meta.updates = value('updates');
  return meta;
}

/** The hidden "website" field: anything in it marks the submission as spam. */
export function honeypotValue() {
  return $('website').value;
}

/** `callback()` runs after any change to a field or a tag. */
export function initDetails(callback) {
  onChange = callback;
  buildTags();
  bindFields();
  bindUpdateChoice();
}

/** Clear the form for another game. The fields in `keep` (who you are) stay filled in. */
export function resetDetails(keep = []) {
  const kept = keep.map((name) => [name, $(name).value]);
  form.reset();
  for (const [name, v] of kept) $(name).value = v;
  more.open = false;
  showUpdateChoice();
  pendingSlug = '';
  updatesStatus.textContent = '';
  tags = [];
  prefilledTitle = '';
  renderTags();
  touched.clear();
  for (const name of FIELDS) showFieldError(name, '');
  for (const name of COUNTED) updateCounter(name);
  saveDraft();
  onChange();
}
