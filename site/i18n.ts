// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * The site in every language. Each page is written once per language: English at the
 * site's top, the others each in a folder (`fr/radios/`). A page's file sits in
 * `pages/[...lang]/`, takes its addresses from {@link localePaths} and starts by putting
 * its language in use ({@link startPage}).
 *
 * The language in use is one setting for the whole build (src/i18n/index.ts), which works
 * because Astro writes one page at a time (`build.concurrency`, astro.config.ts) and a
 * page's script runs before anything of the page is rendered.
 */
import { useLocale } from '../src/i18n/catalogs.ts';
import { DEFAULT_LOCALE, localeInfo, LOCALES, type Locale, type LocaleInfo } from '../src/i18n/locales.ts';

/** The addresses of a page: one per language. English has no folder, which Astro spells `undefined`. */
export function localePaths(): { params: { lang: string | undefined } }[] {
  return LOCALES.map((l) => ({ params: { lang: l.path || undefined } }));
}

/**
 * Puts the language of the page being written in use, and returns it.
 * @param lang the page's `lang` parameter: a language's folder, or undefined for English
 */
export function startPage(lang: string | undefined): LocaleInfo {
  const found: Locale = LOCALES.find((l) => l.path === (lang ?? ''))?.id ?? DEFAULT_LOCALE;
  useLocale(found);
  return localeInfo(found);
}

/** The site's top as the build has it, with a slash at the end. */
export function siteTop(): string {
  return import.meta.env.BASE_URL.replace(/\/?$/, '/');
}

/**
 * The address of one of the site's pages in a language, from the path it has in English:
 * `pageHref(locale, 'backups/#c62')`.
 */
export function pageHref(locale: Pick<LocaleInfo, 'path'>, path = ''): string {
  return siteTop() + (locale.path ? `${locale.path}/` : '') + path;
}
