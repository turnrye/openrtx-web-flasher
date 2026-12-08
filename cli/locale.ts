// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * Which language the command line speaks: the one asked for with --lang, else the one
 * the terminal is set to, else the computer's own.
 */
import { t } from '../src/i18n/index.ts';
import { DEFAULT_LOCALE, LOCALES, matchLocale, pickLocale, type Locale } from '../src/i18n/locales.ts';
import { UsageError } from './args.ts';

/** True for the locale names that mean "no language": C, POSIX, and C.UTF-8. */
function untranslated(name: string): boolean {
  return /^(C|POSIX)([.@].*)?$/.test(name);
}

/**
 * The language the environment asks for, the way gettext reads it; null when it asks for
 * none of ours, or for nothing.
 *
 * The locale for messages is the first of LC_ALL, LC_MESSAGES and LANG that is set and
 * not empty. When that is C or POSIX the answer is English, whatever else is set: it is
 * how a script asks for text it can read. Otherwise LANGUAGE, a list of languages in
 * order of preference, comes before it.
 */
function environmentLocale(env: Record<string, string | undefined>): Locale | null {
  const messages = [env.LC_ALL, env.LC_MESSAGES, env.LANG].find((value) => value);
  if (messages && untranslated(messages)) return DEFAULT_LOCALE;
  return pickLocale([...(env.LANGUAGE ?? '').split(':'), messages]);
}

/**
 * The language to use.
 * @param asked the --lang option, when it was given; a value that fits no language is a UsageError
 * @param env the environment variables
 * @param system the computer's own language as Intl reports it, which is what answers on
 *   Windows and macOS, where the variables are usually not set
 */
export function cliLocale(
  asked: string | undefined,
  env: Record<string, string | undefined>,
  system?: string,
): Locale {
  if (asked !== undefined) {
    const found = matchLocale(asked);
    if (found) return found;
    throw new UsageError(
      // i18n: {asked} is what was typed after --lang; {languages} is a list of language codes: en, es, fr
      t('There is no language "{asked}". --lang takes one of: {languages}.', {
        asked,
        languages: LOCALES.map((l) => l.id).join(', '),
      }),
    );
  }
  return environmentLocale(env) ?? (system ? matchLocale(system) : null) ?? DEFAULT_LOCALE;
}
