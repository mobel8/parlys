import { app } from 'electron';
import { join } from 'path';
import { pathToFileURL } from 'url';

/** Trust only the application's entry document, never arbitrary local HTML. */
export function isTrustedRendererUrl(value: string): boolean {
  try {
    const url = new URL(value);
    url.hash = '';
    url.search = '';
    const bundled = pathToFileURL(join(__dirname, '..', '..', 'renderer', 'index.html'));
    if (url.href === bundled.href) return true;
    const devUrl = process.env.VITE_DEV_SERVER_URL;
    return !app.isPackaged && !!devUrl && url.origin === new URL(devUrl).origin;
  } catch {
    return false;
  }
}

/** Only web links may leave the sandbox through the OS URL handler. */
export function isSafeExternalUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return (url.protocol === 'https:' || url.protocol === 'http:') && !url.username && !url.password;
  } catch {
    return false;
  }
}
