// SPDX-License-Identifier: GPL-3.0-or-later
// A locales/*.po file as a module: scripts/vite-po.mjs turns it into its catalogue.
declare module '*.po' {
  const catalog: Readonly<Record<string, string>>;
  export default catalog;
}
