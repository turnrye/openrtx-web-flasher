// SPDX-License-Identifier: GPL-3.0-or-later
/** Types of vite-po.mjs, for the build configurations that use it. */
import type { Plugin } from 'vite';

/** Lets the code import a locales/*.po file as its catalogue. */
export function po(): Plugin;
