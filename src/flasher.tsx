// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * The flasher as the site mounts it: in the language of the page it is on. An English
 * page shows it at once; any other waits for that language's catalogue first, so nothing
 * is drawn in English and then redrawn.
 */
import { useEffect, useState } from 'preact/hooks';
import { App } from './app.tsx';
import { loadPageLocale } from './i18n/browser.ts';

/** Starts loading the page's language when the script loads; null when it is English. */
const loading = loadPageLocale();

/** The flasher, once its language is there. */
export function Flasher() {
  const [ready, setReady] = useState(loading === null);
  useEffect(() => {
    void loading?.then(() => setReady(true));
  }, []);
  return ready ? <App /> : null;
}
