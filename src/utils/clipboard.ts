/**
 * Clipboard writes that never throw and always report what happened.
 *
 * `navigator.clipboard` rejects in insecure contexts, when the document is not
 * focused, and when permission is denied. Callers that awaited it without a
 * catch left unhandled rejections behind; callers that did not await it showed
 * "Copied" even when nothing was copied. Both now funnel through here.
 */
export async function copyText(text: string): Promise<boolean> {
  const value = text ?? '';
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(value);
      return true;
    }
  } catch {
  }
  return legacyCopy(value);
}

/** `execCommand` fallback for older WebViews and denied clipboard permission. */
function legacyCopy(text: string): boolean {
  if (typeof document === 'undefined') return false;
  try {
    const textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.setAttribute('readonly', '');
    textarea.style.position = 'fixed';
    textarea.style.top = '0';
    textarea.style.opacity = '0';
    document.body.appendChild(textarea);
    textarea.select();
    textarea.setSelectionRange(0, textarea.value.length);
    const ok = document.execCommand('copy');
    document.body.removeChild(textarea);
    return ok;
  } catch {
    return false;
  }
}
