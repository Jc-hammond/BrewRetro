// upload.html: make a cartridge. One cart sits beside the steps, the same one the library shows,
// and each step does one thing to it (upload-steps.js shows them as a row of LEDs):
//   1. Insert  upload-rom.js      drop a .gbc; it is checked here and names the cart
//   2. Play    upload-cover.js    play it on the handheld and Print a frame onto the label
//   3. Label   upload-details.js  title, description, name and tags; the rest is optional
//   4. Send    upload-review.js, upload-submit.js  review it all, add an email, send
// upload-cart.js keeps the cart in step with everything. When the submission is accepted the
// cart is stamped and a claim ticket shows its id.
import { copyText } from './clipboard.js';
import { initPage } from './site.js';
import {
  clearCartCover, emptyCart, insertCart, printCart, setCartLabel, stampCart,
} from './upload-cart.js';
import {
  currentCover, focusCapture, initCoverStep, quietPlayer, resetCoverStep, setCoverStatus,
  showRomInPlayer, stopPlayer,
} from './upload-cover.js';
import {
  buildMeta, clearDraft, focusField, honeypotValue, initDetails, invalidFields, isUpdate, LABEL_FIELDS,
  labelValues, offerTitle, resetDetails, restoreDraft, SEND_FIELDS, showFieldError, updatedGame, validateFields,
} from './upload-details.js';
import { renderReview } from './upload-review.js';
import {
  currentRom, focusRomStep, initRomStep, noteDraftKept, resetRomStep, romSummary, romTitle,
  showRomRejected,
} from './upload-rom.js';
import {
  announce, currentStep, goToStep, initSteps, refreshSteps, scrollToBench, showSteps,
} from './upload-steps.js';
import { clearSubmitError, isSending, sendSubmission, showSubmitError } from './upload-submit.js';

const $ = (id) => document.getElementById(id);
const success = $('success');
const missing = $('missing');
const copyButton = $('copy-id');

// "Upload another" keeps who you are; everything about the game starts fresh.
const KEPT_FOR_NEXT_GAME = ['creatorName', 'creatorUrl', 'contactEmail'];

const labelReady = () => invalidFields(LABEL_FIELDS).length === 0;

/** Step n can be shown once every step before it is done. */
function reachable(n) {
  if (n === 1) return true;
  if (n === 2) return Boolean(currentRom());
  if (n === 3) return Boolean(currentRom() && currentCover());
  return Boolean(currentRom() && currentCover() && labelReady());
}

function done(n) {
  return n < 4 && reachable(n + 1);
}

/** What still stands between the visitor and sending, said beside the send button. */
function updateMissing() {
  const needs = [];
  if (!currentRom()) needs.push('your ROM');
  if (!currentCover()) needs.push('a printed cover');
  if (!labelReady()) needs.push('the label details');
  const sendProblems = invalidFields(SEND_FIELDS);
  if (sendProblems.includes('contactEmail')) needs.push('your email');
  if (sendProblems.includes('confirmOriginal')) needs.push('the tick to say the game is yours to share');
  const list = needs.length > 1 ? `${needs.slice(0, -1).join(', ')} and ${needs.at(-1)}` : needs[0];
  missing.textContent = needs.length ? `Still needed: ${list}.` : 'Ready to send.';
  missing.classList.toggle('is-ready', !needs.length);
}

/** Any change to the details: the cart, the LEDs and the send checklist follow. */
function onDetailsChange() {
  setCartLabel(labelValues());
  refreshSteps();
  if (currentStep() === 4) updateMissing();
}

function edit(step, field) {
  if (!goToStep(step, { focus: !field })) return;
  if (field) focusField(field);
}

function onStepChange(step, previous) {
  if (previous === 2) quietPlayer();
  if (step === 4) {
    renderReview({ rom: currentRom(), cover: currentCover(), meta: buildMeta(), updated: updatedGame() }, edit);
    updateMissing();
  }
}

function onRom(rom) {
  showRomInPlayer(rom.bytes, romTitle(rom));
  clearCartCover();
  insertCart();
  offerTitle(romTitle(rom));
  $('rom-chip').textContent = romSummary(rom);
  goToStep(2, { note: `${rom.name} inserted.` });
}

function onCover(cover) {
  printCart(cover.url);
  refreshSteps();
}

function toLabelStep() {
  if (goToStep(3)) return;
  setCoverStatus('Print a screen first: press Play on the handheld, then Print when it looks good.', true);
  focusCapture();
}

/** Put a server error next to what it is about, keeping everything the visitor has done. */
function placeProblem(problem) {
  if (!problem) return;
  if (problem.field) {
    const onSendStep = SEND_FIELDS.includes(problem.field);
    goToStep(onSendStep ? 4 : 3, { focus: false });
    showFieldError(problem.field, problem.message);
    if (onSendStep) showSubmitError('One of the details needs fixing before we can accept it.', { focusBox: false });
    focusField(problem.field);
    announce(`Not sent. ${problem.message}`);
  } else if (problem.rom) {
    goToStep(1, { focus: false });
    showRomRejected(problem.rom);
    focusRomStep();
  } else if (problem.cover) {
    goToStep(2, { focus: false });
    setCoverStatus(problem.cover, true);
    focusCapture();
  }
}

async function send() {
  if (isSending()) return;
  clearSubmitError();
  // Steps 1 to 3 cannot be passed without these, but a server error can send the visitor back.
  if (!reachable(4)) {
    const step = [1, 2, 3].find((n) => !done(n));
    goToStep(step);
    if (step === 3) focusField(validateFields(LABEL_FIELDS));
    return;
  }
  const invalid = validateFields(SEND_FIELDS);
  if (invalid) {
    updateMissing();
    focusField(invalid);
    return;
  }
  const rom = currentRom();
  const result = await sendSubmission({
    romBytes: rom.bytes, coverBytes: currentCover().bytes, meta: buildMeta(), honeypot: honeypotValue(),
  });
  if (result.id) showSuccess(result.id, buildMeta().title);
  else placeProblem(result.problem);
}

// Enter in a field submits the form: in step 3 that means "next", in step 4 "send".
function onSubmit(e) {
  e.preventDefault();
  if (currentStep() === 3) {
    const invalid = validateFields(LABEL_FIELDS);
    if (invalid) focusField(invalid);
    else goToStep(4);
  } else if (currentStep() === 4) {
    send();
  }
}

const SUCCESS_TEXT = {
  game: 'A person will play it and add it to the library if it fits, usually within a few days. If there are questions, we will email you.',
  update: 'A person will play it and, if it fits, put it in place of the version in the library, usually within a few days. Its page, plays and likes stay. If there are questions, we will email you.',
};

function showSuccess(id, title) {
  $('success-text').textContent = isUpdate() ? SUCCESS_TEXT.update : SUCCESS_TEXT.game;
  clearDraft();
  stopPlayer();
  $('success-id').textContent = id;
  $('ticket-title').textContent = title;
  $('ticket-date').textContent = new Date().toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
  copyButton.textContent = 'Copy number';
  showSteps(false);
  stampCart(true);
  success.hidden = false;
  success.focus({ preventScroll: true });
  scrollToBench();
}

function startOver() {
  resetDetails(KEPT_FOR_NEXT_GAME);
  clearSubmitError();
  resetCoverStep();
  resetRomStep();
  emptyCart();
  onDetailsChange();
  success.hidden = true;
  showSteps(true);
  goToStep(1);
}

async function copyId() {
  const ok = await copyText($('success-id').textContent);
  copyButton.textContent = ok ? 'Copied' : 'Select and copy it';
}

initPage();
initDetails(onDetailsChange);
initRomStep(onRom);
initCoverStep(onCover);
initSteps({ reachable, done, onChange: onStepChange });
$('details-form').addEventListener('submit', onSubmit);
$('cover-next').addEventListener('click', toLabelStep);
$('again-button').addEventListener('click', startOver);
copyButton.addEventListener('click', copyId);
// Restore now so nothing is lost, even before the visitor gets back to the details.
if (restoreDraft()) noteDraftKept();
onDetailsChange();
$('bench').hidden = false;
