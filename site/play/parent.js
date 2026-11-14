/*
 * Messages between the player and the page that frames it. Every message the
 * player posts goes through send(); every command it accepts comes through
 * onCommand(). Shapes: SPEC.md "Player contract", SPEC-V1-UPLOAD.md
 * "Player local ROM mode", SPEC-V2.md "Shared browser storage".
 */
import { MSG_SOURCE, slug } from './config.js';

const framed = window.parent !== window;

function send(msg, targetOrigin, transfer) {
  if (!framed) return;
  try { window.parent.postMessage(msg, targetOrigin, transfer); } catch (_) { /* parent gone: nobody to tell */ }
}

/** Lifecycle event (ready, started, paused, resumed, error) for any embedding page. */
export function notify(type, extra) {
  send(Object.assign({ source: MSG_SOURCE, type, slug }, extra), '*', []);
}

/** The visitor picked a shell colour; the parent page re-tints to match. */
export function notifyShell(shell) {
  send({ source: MSG_SOURCE, type: 'shell', shell }, '*', []);
}

/** Answer to a command. Same origin only: replies can carry game data. */
export function reply(type, extra, transfer) {
  send(Object.assign({ source: MSG_SOURCE, type }, extra), location.origin, transfer || []);
}

/** Accept { target: MSG_SOURCE, type, ... } commands from a same-origin parent only. */
export function onCommand(handler) {
  window.addEventListener('message', (event) => {
    if (!framed || event.source !== window.parent || event.origin !== location.origin) return;
    const d = event.data;
    if (!d || typeof d !== 'object' || d.target !== MSG_SOURCE) return;
    handler(d);
  });
}
