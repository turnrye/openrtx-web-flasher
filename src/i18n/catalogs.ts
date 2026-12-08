// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * Every language's catalogue in one module, for the places that cannot wait for a
 * download: the command line, which is one file, and the site's build. The page loads
 * only the one it needs (browser.ts).
 */
import es from '../../locales/es.po';
import fr from '../../locales/fr.po';
import ja from '../../locales/ja.po';
import zhHans from '../../locales/zh_Hans.po';
import { setLocale, type Catalog } from './index.ts';
import type { Locale } from './locales.ts';

/** The catalogue of each language; English is the source and has none. */
export const CATALOGS: Readonly<Record<Locale, Catalog>> = {
  en: {},
  es,
  fr,
  ja,
  'zh-Hans': zhHans,
};

/** Puts `locale` in use, with its catalogue. */
export function useLocale(locale: Locale): void {
  setLocale(locale, CATALOGS[locale]);
}
