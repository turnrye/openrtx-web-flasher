// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * What the page shows while it talks to a radio: the meter, a line that says what is
 * happening and for how long, the last thing the radio said, and a console that fills
 * in as it goes. A slow link (a C62 is read at about 7 KB a second) must still look
 * alive, so the line carries amounts and a clock, not only a percentage.
 */
import { useEffect, useRef, useState } from 'preact/hooks';
import type { Progress } from '../flash/types.ts';
import { msg, t } from '../i18n/index.ts';
import { formatSize, Meter } from './common.tsx';

/** What each phase is called in the status line, in English; shown through `t`. */
const PHASE_TEXT: Record<Progress['phase'], string> = {
  connect: msg('Connecting to the radio'),
  // i18n: start of the status line while a radio's memory is read, e.g. "Reading · 128 KB of 4.0 MB · 0:25 elapsed"
  read: msg('Reading'),
  // i18n: start of the status line while a radio's memory is erased
  erase: msg('Erasing'),
  // i18n: start of the status line while firmware is written to a radio
  write: msg('Writing'),
  verify: msg('Checking what was written'),
  // i18n: start of the status line when a read or a write has finished
  done: msg('Done'),
};

/** Phases whose progress counts bytes. */
const COUNTS_BYTES: Progress['phase'][] = ['read', 'write', 'verify'];

/** "0:07" or "12:40". */
export function clock(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

/**
 * How long the rest of a phase will take, from how far it got in `elapsedMs`. Empty until
 * there is enough to go on: a few seconds and some progress.
 */
export function remaining(done: number, total: number, elapsedMs: number): string {
  if (elapsedMs < 4000 || done <= 0 || done >= total) return '';
  const seconds = (elapsedMs / 1000) * ((total - done) / done);
  // i18n: time left in a read or a write; one item of the status line
  if (seconds < 50) return t('under a minute left');
  // i18n: time left in a read or a write; one item of the status line
  if (seconds < 90) return t('about a minute left');
  // i18n: time left in a read or a write; {n} is a number of minutes, 2 or more
  return t('about {n} min left', { n: Math.round(seconds / 60) });
}

/** The line that says what is happening: the phase, how much, for how long, how much longer. */
export function describe(
  progress: Progress,
  elapsedMs: number,
  phaseMs: number,
  phaseStartDone: number,
): string {
  // The line is a row of separate facts, each a message of its own, with a dot between them.
  const parts = [t(PHASE_TEXT[progress.phase])];
  if (COUNTS_BYTES.includes(progress.phase) && progress.total > 1) {
    parts.push(
      // i18n: how much of a read or a write is done; both are sizes, e.g. "128 KB of 4.0 MB"
      t('{done} of {total}', { done: formatSize(progress.done), total: formatSize(progress.total) }),
    );
  }
  // i18n: {time} is minutes and seconds since the read or write began, e.g. "0:25"
  parts.push(t('{time} elapsed', { time: clock(elapsedMs) }));
  const left = remaining(progress.done - phaseStartDone, progress.total - phaseStartDone, phaseMs);
  if (left) parts.push(left);
  return parts.join(' · ');
}

/**
 * Decides which progress reports are worth drawing: a new phase, the end, and otherwise
 * one about every `intervalMs`. Flashers report far more often than a screen needs.
 */
export function paintGate(intervalMs = 150): (progress: Progress) => boolean {
  let phase = '';
  let at = 0;
  return (progress) => {
    const now = performance.now();
    if (progress.phase !== phase || progress.done >= progress.total || now - at >= intervalMs) {
      phase = progress.phase;
      at = now;
      return true;
    }
    return false;
  };
}

/** The lines the flasher or reader logged, in a box that opens on demand and follows the end. */
export function Console({ lines, running }: { lines: string[]; running: boolean }) {
  const pre = useRef<HTMLPreElement>(null);
  useEffect(() => {
    const element = pre.current;
    if (element) element.scrollTop = element.scrollHeight;
  }, [lines.length]);
  if (lines.length === 0 && !running) return null;
  return (
    <details class="collapse-arrow collapse border border-separator bg-base-200" data-testid="console">
      <summary class="collapse-title min-h-0 py-2 text-sm text-base-content/80">
        {lines.length > 0
          ? // i18n: heading of the folded box with the log; {n} is how many lines it holds
            t('Console ({n, plural, one {# line} other {# lines}})', { n: lines.length })
          : // i18n: heading of the folded box with the log, while it is empty
            t('Console')}
      </summary>
      <div class="collapse-content">
        <pre
          ref={pre}
          class="max-h-64 overflow-auto font-mono text-sm break-words whitespace-pre-wrap"
          data-testid="log"
        >
          {lines.length > 0 ? lines.join('\n') : t('Nothing yet.')}
        </pre>
      </div>
    </details>
  );
}

interface Props {
  progress: Progress;
  /** True while the radio is being read or written. */
  running: boolean;
  failed?: boolean;
  /** What was logged so far, oldest line first. */
  log: string[];
  /** When this attempt started, from Date.now(). */
  startedAt: number;
}

/** Meter, status line, last message and console for one read or write of the radio. */
export function Activity({ progress, running, failed, log, startedAt }: Props) {
  const [now, setNow] = useState(() => Date.now());
  // When the current phase began and how far along it already was, for the time estimate.
  const phase = useRef({ name: progress.phase, at: startedAt, done: progress.done });
  if (phase.current.name !== progress.phase) {
    phase.current = { name: progress.phase, at: Date.now(), done: progress.done };
  }

  // The clock keeps moving while the radio is quiet.
  useEffect(() => {
    if (!running) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [running]);

  const last = log.at(-1);
  return (
    <div class="flex flex-col gap-2">
      <Meter progress={progress} failed={failed} active={running} />
      {running && (
        <>
          <p class="tabular-nums" role="status" data-testid="activity">
            {describe(progress, now - startedAt, now - phase.current.at, phase.current.done)}
          </p>
          {last && (
            <p class="truncate text-sm text-muted" data-testid="activity-last">
              {last}
            </p>
          )}
        </>
      )}
      <Console lines={log} running={running} />
    </div>
  );
}
