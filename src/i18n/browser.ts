// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * The page's language. The site has a copy of every page per language (`/fr/`, `/ja/`),
 * and the page's `lang` attribute says which one this is; the script in
 * site/layouts/Page.astro sends a reader to theirs before anything shows. Here the
 * flasher takes that language and downloads its catalogue, and no other.
 */
import { setLocale, type Catalog } from './index.ts';
import { DEFAULT_LOCALE, matchLocale, type Locale } from './locales.ts';

/** Each language's catalogue as its own chunk. */
const LOADERS: Record<Exclude<Locale, 'en'>, () => Promise<{ default: Catalog }>> = {
  es: () => import('../../locales/es.po'),
  fr: () => import('../../locales/fr.po'),
  ja: () => import('../../locales/ja.po'),
  'zh-Hans': () => import('../../locales/zh_Hans.po'),
};

/** The language of the page this is. */
export function pageLocale(): Locale {
  return matchLocale(document.documentElement.lang) ?? DEFAULT_LOCALE;
}

/**
 * Puts the page's language in use. English is in use from the start, so this returns
 * null for it; for any other language it resolves once the catalogue is there. A
 * catalogue that cannot be loaded leaves the page in English.
 */
export function loadPageLocale(): Promise<void> | null {
  const locale = pageLocale();
  if (locale === 'en') return null;
  return LOADERS[locale]().then(
    (module) => setLocale(locale, module.default),
    () => undefined,
  );
}
