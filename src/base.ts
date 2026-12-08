// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * Where the site's files are. The flasher is one page of a site that may be served from
 * a domain's root, from `/<repo>/` on a Pages host or from a pull request's preview
 * folder; the build knows which (`SITE_BASE`, astro.config.ts). The drawings, the
 * mirrored firmware and cskburn sit at the top of the site, not beside the page.
 *
 * The site's pages exist once per language, the other languages each in a folder of
 * their own (`fr/backups/`); the files do not.
 */
import { locale } from './i18n/index.ts';
import { localeInfo } from './i18n/locales.ts';

/** The site's base path as the build has it, with a slash at the end. */
function basePath(): string {
  const base: string = import.meta.env.BASE_URL ?? '/';
  return base.endsWith('/') ? base : `${base}/`;
}

/** The absolute address of a file of the site, given its path from the site's top. */
export function siteUrl(path = ''): string {
  return new URL(basePath() + path.replace(/^\/+/, ''), document.baseURI).href;
}

/**
 * The absolute address of one of the site's pages in the language in use, given its path
 * from the site's top: `pageUrl('backups/#c62')`.
 */
export function pageUrl(path = ''): string {
  const folder = localeInfo(locale()).path;
  return siteUrl((folder ? `${folder}/` : '') + path.replace(/^\/+/, ''));
}
