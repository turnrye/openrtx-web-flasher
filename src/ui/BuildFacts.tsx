// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * What tells one build from another once it is chosen: the commit it was made from, when
 * it was made, and its page (the release notes or the CI run). The page keeps these in
 * sight from the choice to the report, so nobody has to trust a label like "master".
 */
import type { Build } from '../firmware/builds.ts';
import { format, msg, t } from '../i18n/index.ts';
import { formatDateTime, Out } from './common.tsx';

/** The first seven characters of a commit, as GitHub shortens it. */
export function shortCommit(sha: string): string {
  return sha.slice(0, 7);
}

// i18n: {sha} is the short form of a commit, e.g. "commit fa09ad4"
const COMMIT = msg('commit {sha}');

/** What happened at a build's date: a release was published, a backup taken, a build made. */
function dated(build: Build): string {
  // i18n: when a backup was taken; {date} is a date and time, e.g. "taken 25 Nov 2026, 11:20"
  if (build.backup) return msg('taken {date}');
  // i18n: when an OpenRTX release was published; {date} is a date and time
  if (build.kind === 'release') return msg('released {date}');
  // i18n: when a firmware build was made; {date} is a date and time
  return msg('built {date}');
}

/** What a build's page is called on a link. */
function pageName(build: Build): string {
  return build.kind === 'release' ? t('Release notes') : t('CI run');
}

/**
 * The facts of a build, in the page's language or, for the log, in English with the date
 * as the reader's system writes it.
 */
function facts(build: Build, english: boolean): string[] {
  const say = english ? format : t;
  return [
    build.sha ? say(COMMIT, { sha: shortCommit(build.sha) }) : '',
    build.date
      ? say(dated(build), {
          date: english ? formatDateTime(build.date, undefined) : formatDateTime(build.date),
        })
      : '',
  ].filter(Boolean);
}

/** The facts as words: "commit fa09ad4", "built 25 Nov 2026, 11:20". Empty for a file with neither. */
export function buildFacts(build: Build): string[] {
  return facts(build, false);
}

/**
 * One line that names a build: "PR #588, commit feedc0d, built 20 Nov 2026, 02:00". In
 * English for the log, which goes into public reports; with `shown`, in the page's
 * language for a sentence the page shows.
 */
export function describeBuild(build: Build, shown = false): string {
  return [build.label, ...facts(build, !shown)].join(', ');
}

/** The facts and the link to the build's page; nothing for a build that has neither. */
export function BuildFacts({ build, testid }: { build: Build; testid?: string }) {
  const facts = buildFacts(build);
  if (facts.length === 0 && !build.url) return null;
  return (
    <span data-testid={testid}>
      {facts.join(' · ')}
      {build.url && (
        <>
          {facts.length > 0 && ' · '}
          <Out href={build.url} testid="build-page">
            {pageName(build)}
          </Out>
        </>
      )}
    </span>
  );
}
