// Copying text to the clipboard, with a fallback for browsers or contexts without the async API.

/**
 * Copy `text`. Falls back to selecting `fallbackField` (a textarea already holding the text, so
 * the selection stays visible) or a temporary hidden one, and execCommand('copy').
 * Resolves to true when the text reached the clipboard.
 */
export async function copyText(text, fallbackField) {
  if (navigator.clipboard && window.isSecureContext) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      /* fall back below */
    }
  }
  let field = fallbackField;
  let temp = null;
  if (!field) {
    temp = field = document.createElement('textarea');
    field.value = text;
    field.setAttribute('readonly', '');
    field.style.position = 'fixed';
    field.style.opacity = '0';
    document.body.append(field);
  }
  const active = document.activeElement;
  field.focus({ preventScroll: true });
  field.select();
  field.setSelectionRange(0, field.value.length);
  let ok = false;
  try {
    ok = document.execCommand('copy');
  } catch {
    ok = false;
  }
  if (temp) temp.remove();
  // Give keyboard focus back to whatever triggered the copy.
  if (active && active !== field && active.focus) active.focus({ preventScroll: true });
  return ok;
}
