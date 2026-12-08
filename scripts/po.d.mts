// SPDX-License-Identifier: GPL-3.0-or-later
/** Types of po.mjs, for the tests of the catalogues. */

/** One message of a catalogue. */
export interface Entry {
  /** msgctxt. */
  context?: string;
  /** The English text. */
  id: string;
  /** The translation; empty when there is none. */
  str: string;
  /** Comments for the translator. */
  notes?: string[];
  /** The files the text is used in. */
  refs?: string[];
  /** Flags, such as `fuzzy`. */
  flags?: string[];
  /** The translator's own comments. */
  comments?: string[];
}

/** What separates a message's context from its text in a catalogue's key. */
export const CONTEXT_SEPARATOR: string;

/** Parses a PO file into its header's text and its messages. */
export function parsePo(text: string): { header: string; entries: Entry[] };

/** Writes a PO file. */
export function serializePo(header: string, entries: Entry[]): string;

/** The key of a message in a catalogue. */
export function keyOf(entry: Pick<Entry, 'context' | 'id'>): string;

/** A PO file as the catalogue the flasher loads; untranslated and fuzzy messages are left out. */
export function catalogOf(text: string): Record<string, string>;
