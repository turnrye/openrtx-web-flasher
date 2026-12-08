// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * The firmware choice in the page's address, so that a link can lead straight to it.
 * The radio is the address's `#…` (src/app.tsx); the firmware is in its `?…`:
 *
 *     ?firmware=release                         the current release
 *     ?firmware=dev                             the development build
 *     ?firmware=v0.4.1                          a past release, by its name
 *     ?firmware=file                            "Other", File: nothing to fill in
 *     ?repo=sp5wwp/OpenRTX&branch=c62/tetra     "Other", Branch or pull request, filled in
 *     ?pr=588                                   the same for a pull request of OpenRTX itself
 *
 * `repo`, `branch` and `pr` mean a CI build without `firmware=ci` being said. `branch`
 * takes whatever the field on the page takes: a branch, `owner:branch`, a GitHub link.
 * The page reads the link once when the firmware step first shows, and from then on
 * writes the choice back, so the address can be copied at any time.
 */

/** A firmware choice as an address carries it. */
export type FirmwareLink =
  | { kind: 'release' | 'dev' | 'file' }
  /** A past release, by the name the page shows for it ("v0.4.1"). */
  | { kind: 'past'; version: string }
  /** A CI build: the two fields of the page's form, as they would be typed. Either may be empty. */
  | { kind: 'ci'; repo: string; ref: string };

/** The parameters this module owns. */
const PARAMS = ['firmware', 'repo', 'branch', 'pr'] as const;

/**
 * The firmware choice an address names, or null when it names none.
 * @param search the address's query: `location.search`
 */
export function readFirmwareLink(search: string): FirmwareLink | null {
  const params = new URLSearchParams(search);
  const firmware = params.get('firmware')?.trim() ?? '';
  const repo = params.get('repo')?.trim() ?? '';
  const pr = /^#?(\d+)$/.exec(params.get('pr')?.trim() ?? '')?.[1];
  const ref = pr ? `#${pr}` : (params.get('branch')?.trim() ?? '');
  if (repo || ref || firmware === 'ci') return { kind: 'ci', repo, ref };
  if (firmware === 'release' || firmware === 'dev' || firmware === 'file') return { kind: firmware };
  // "master" is what the development build is called on its tile.
  if (firmware === 'master') return { kind: 'dev' };
  return firmware ? { kind: 'past', version: firmware } : null;
}

/**
 * An address's query with the firmware choice set to `link`, or taken out for null.
 * Whatever else the query holds (`sim`, `lang`) is kept.
 * @param search the query as it is: `location.search`
 * @returns the new query, with its `?`, or empty when nothing is left
 */
export function writeFirmwareLink(search: string, link: FirmwareLink | null): string {
  const params = new URLSearchParams(search);
  for (const name of PARAMS) params.delete(name);
  if (link?.kind === 'past') params.set('firmware', link.version);
  else if (link?.kind === 'ci') {
    const pr = /^#?(\d+)$/.exec(link.ref.trim())?.[1];
    if (link.repo.trim()) params.set('repo', link.repo.trim());
    if (pr) params.set('pr', pr);
    else if (link.ref.trim()) params.set('branch', link.ref.trim());
    if (!params.has('repo') && !params.has('pr') && !params.has('branch')) params.set('firmware', 'ci');
  } else if (link) params.set('firmware', link.kind);
  // Slashes and colons are allowed in a query as they are, and a branch reads better with them.
  const query = params.toString().replaceAll('%2F', '/').replaceAll('%3A', ':');
  return query ? `?${query}` : '';
}

/** Puts the firmware choice in the page's address, in place: no new entry in the history. */
export function rememberFirmwareLink(link: FirmwareLink | null): void {
  const query = writeFirmwareLink(location.search, link);
  if (query !== location.search) {
    history.replaceState(history.state, '', location.pathname + query + location.hash);
  }
}
