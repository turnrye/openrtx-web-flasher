// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * Shared types for the flashers. A flasher is a plain async function that takes an
 * already-chosen device (WebUSB, Web Serial or WebHID object), the firmware bytes and a
 * FlashContext. It never touches `navigator`, so the same code runs against the
 * simulators in src/sim.
 */
import { t } from '../i18n/index.ts';

/** What the flasher is doing right now. */
export type Phase = 'connect' | 'read' | 'erase' | 'write' | 'verify' | 'done';

/** Progress report: `done` of `total` bytes (or steps) in `phase`. */
export interface Progress {
  phase: Phase;
  done: number;
  total: number;
}

/** Callbacks a flasher uses to talk to the page. */
export interface FlashContext {
  /** One human-readable log line. */
  log(message: string): void;
  /** Progress update; called often, must be cheap. */
  progress(p: Progress): void;
  /** Sleep, injectable so simulator tests run without real delays. */
  sleep(ms: number): Promise<void>;
}

/** One block of bytes and the flash address it belongs at. */
export interface Segment {
  address: number;
  data: Uint8Array;
}

/**
 * Error with a message that is safe to show to the user as-is, in the language in use.
 * `english` is the same message in English, for the log and for what a backup records
 * about itself: both stay in English whatever the page speaks.
 */
export class FlashError extends Error {
  /** The message in English; the message itself when no other was given. */
  readonly english: string;

  constructor(message: string, english: string = message) {
    super(message);
    this.name = 'FlashError';
    this.english = english;
  }
}

/**
 * A FlashError from an English message that `msg()` marked: shown in the language in use,
 * with the English kept for the log.
 *
 *     throw flashError(msg('The radio did not switch to memory bank {bank}.', { bank }));
 */
export function flashError(english: string): FlashError {
  return new FlashError(t(english), english);
}

/** Text of a thrown value. */
export function messageOf(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** Text of a thrown value for the log: the English of a FlashError, anything else as it is. */
export function englishOf(e: unknown): string {
  return e instanceof FlashError ? e.english : messageOf(e);
}

/**
 * A backup was not written because the radio that is connected is not the one it was
 * read from. Nothing was written to that radio.
 */
export class WrongRadioError extends FlashError {
  constructor(message: string, english: string = message) {
    super(message, english);
    this.name = 'WrongRadioError';
  }
}

/** FlashContext that discards output; handy in tests. */
export function quietContext(overrides: Partial<FlashContext> = {}): FlashContext {
  return {
    log: () => {},
    progress: () => {},
    sleep: () => Promise.resolve(),
    ...overrides,
  };
}
