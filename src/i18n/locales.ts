// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * The languages the flasher speaks. English is the source and needs no file; each other
 * language is `locales/<file>.po`. Adding one: README, "Languages".
 */

/** One language. */
export interface LocaleInfo {
  /** BCP 47 tag, as the page's `lang` attribute has it. */
  id: string;
  /** The language's name in itself, for the language menu. */
  name: string;
  /** Its folder in the site's addresses: the tag in lower case. Empty for English, at the top. */
  path: string;
  /** Its catalogue in locales/, without `.po`: gettext's spelling of the tag. */
  file: string;
}

/** Every language, English first, in the order the language menu shows them. */
export const LOCALES = [
  { id: 'en', name: 'English', path: '', file: '' },
  { id: 'es', name: 'Español', path: 'es', file: 'es' },
  { id: 'fr', name: 'Français', path: 'fr', file: 'fr' },
  { id: 'ja', name: '日本語', path: 'ja', file: 'ja' },
  { id: 'zh-Hans', name: '简体中文', path: 'zh-hans', file: 'zh_Hans' },
] as const satisfies readonly LocaleInfo[];

/** A language's tag. */
export type Locale = (typeof LOCALES)[number]['id'];

/** The language the source is written in. */
export const DEFAULT_LOCALE: Locale = 'en';

/** Where the browser keeps the language a person chose (the page's script and the menu). */
export const LOCALE_STORAGE_KEY = 'ortx-flasher.lang';

/** The address parameter that chooses a language: `?lang=fr`. */
export const LOCALE_PARAM = 'lang';

/** What is known about `locale`. */
export function localeInfo(locale: Locale): LocaleInfo {
  return LOCALES.find((l) => l.id === locale)!;
}

/**
 * The language of ours that fits a language tag, however it is spelled ("fr-CA",
 * "es_MX.UTF-8", "zh-CN", "ZH_hans"); null when none does. Any Chinese gets Simplified
 * Chinese, the only Chinese there is.
 *
 * site/layouts/Page.astro has the same rule in the script that runs before the page shows.
 */
export function matchLocale(tag: string): Locale | null {
  const wanted = tag
    .trim()
    .replace(/[.@].*$/, '')
    .replaceAll('_', '-')
    .toLowerCase();
  if (!wanted) return null;
  const exact = LOCALES.find((l) => l.id.toLowerCase() === wanted);
  if (exact) return exact.id;
  const language = wanted.split('-')[0];
  return LOCALES.find((l) => l.id.toLowerCase().split('-')[0] === language)?.id ?? null;
}

/** The first of `tags`, in the order of preference they come in, that one of our languages fits. */
export function pickLocale(tags: readonly (string | undefined | null)[]): Locale | null {
  for (const tag of tags) {
    const found = tag ? matchLocale(tag) : null;
    if (found) return found;
  }
  return null;
}
