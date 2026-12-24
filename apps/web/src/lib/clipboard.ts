/**
 * Copies text. The Clipboard API exists only in secure contexts (https or localhost); on a plain-http LAN address
 * (section 3) it is missing, so a hidden textarea and the legacy copy command are the fallback. Returns false if
 * neither worked, and the caller tells the person to copy by hand. Never throws.
 */
export async function copyText(text: string): Promise<boolean> {
  try {
    if (window.isSecureContext && navigator.clipboard) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // permission denied or unavailable: try the fallback
  }
  const area = document.createElement('textarea');
  area.value = text;
  area.setAttribute('readonly', '');
  area.style.position = 'fixed';
  area.style.opacity = '0';
  document.body.append(area);
  area.select();
  let copied = false;
  try {
    copied = document.execCommand('copy');
  } catch {
    copied = false;
  }
  area.remove();
  return copied;
}
