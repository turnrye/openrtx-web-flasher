// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * Lets the code import a locales/*.po file as its catalogue (src/i18n/po.d.ts), so the
 * PO files are the only copy of a translation: nothing is generated and checked in.
 * The site (astro.config.ts), the tests (vite.config.ts) and the command line
 * (cli/vite.config.ts) all build with it.
 */
import { catalogOf } from './po.mjs';

/** @returns {import('vite').Plugin} the plugin */
export function po() {
  return {
    name: 'openrtx-flasher-po',
    transform(code, id) {
      if (!id.split('?')[0].endsWith('.po')) return null;
      return { code: `export default ${JSON.stringify(catalogOf(code))};`, map: null };
    },
  };
}
