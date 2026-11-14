// The four steps of upload.html (Insert, Play, Label, Send) and the row of LEDs above them.
// One step shows at a time; nothing typed or captured is lost by moving between them, because
// the steps are only hidden. An LED is lit when its step is done and blinks on the current one;
// any step whose earlier steps are done can be reached from it.

const STEP_COUNT = 4;
const $ = (id) => document.getElementById(id);
const bench = $('bench');
const leds = $('leds');
const ledButtons = [...leds.querySelectorAll('.led-step')];
const sections = Array.from({ length: STEP_COUNT }, (_, i) => $(`step-${i + 1}`));
const announcer = $('announcer');
const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)');

let current = 1;
let rules = { reachable: () => true, done: () => false, onChange: () => {} };

export const currentStep = () => current;

/** Say something once through the page's polite live region. */
export function announce(text) {
  // Clearing first makes a repeated message (the same step twice) be read again.
  announcer.textContent = '';
  setTimeout(() => { announcer.textContent = text; }, 30);
}

/** Line the bench (the LEDs, when shown) up with the top of the window, so what changed starts in full view. */
export function scrollToBench() {
  if (Math.abs(bench.getBoundingClientRect().top) < 2) return;
  bench.scrollIntoView({ block: 'start', behavior: reduceMotion.matches ? 'auto' : 'smooth' });
}

/** Re-light the LEDs from the current state of the flow. Cheap: call it after any change. */
export function refreshSteps() {
  ledButtons.forEach((button, i) => {
    const n = i + 1;
    const isCurrent = n === current;
    const done = rules.done(n);
    const reachable = rules.reachable(n);
    button.classList.toggle('is-done', done);
    if (isCurrent) button.setAttribute('aria-current', 'step');
    else button.removeAttribute('aria-current');
    if (reachable || isCurrent) button.removeAttribute('aria-disabled');
    else button.setAttribute('aria-disabled', 'true');
    let state = '';
    if (isCurrent) state = ', current step';
    else if (done) state = ', done';
    else if (!reachable) state = ', not yet';
    button.querySelector('.led-state').textContent = state;
  });
}

/**
 * Show step `n` if it can be reached, move focus to its heading and announce it, after `note`
 * when there is one. `focus: false` leaves focus for the caller to place. Returns false when the
 * step cannot be reached.
 */
export function goToStep(n, { focus = true, note = '' } = {}) {
  if (n < 1 || n > STEP_COUNT || !rules.reachable(n)) return false;
  const previous = current;
  current = n;
  sections.forEach((section, i) => { section.hidden = i + 1 !== n; });
  bench.dataset.step = String(n);
  refreshSteps();
  if (previous !== n) rules.onChange(n, previous);
  const heading = $(`step-${n}-title`);
  if (focus) {
    heading.focus({ preventScroll: true });
    scrollToBench();
  }
  announce(`${note ? `${note} ` : ''}Step ${n} of ${STEP_COUNT}: ${heading.textContent}.`);
  return true;
}

/** Hide the steps and the LEDs (the confirmation replaces them), or bring them back. */
export function showSteps(on) {
  leds.hidden = !on;
  if (!on) for (const section of sections) section.hidden = true;
}

/**
 * `reachable(n)`: may step n be shown? `done(n)`: is step n complete? `onChange(n, previous)`:
 * runs after the visible step changes.
 */
export function initSteps(options) {
  rules = { ...rules, ...options };
  for (const button of ledButtons) {
    button.addEventListener('click', () => {
      if (button.getAttribute('aria-disabled') !== 'true') goToStep(Number(button.dataset.step));
    });
  }
  // Back and Next buttons inside the steps: <button data-go="n">.
  document.addEventListener('click', (e) => {
    const go = e.target.closest && e.target.closest('[data-go]');
    if (go) goToStep(Number(go.dataset.go));
  });
  refreshSteps();
}
