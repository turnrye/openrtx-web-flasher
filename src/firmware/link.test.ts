// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import { readFirmwareLink, writeFirmwareLink, type FirmwareLink } from './link.ts';

describe('readFirmwareLink', () => {
  it.each<[string, FirmwareLink | null]>([
    ['', null],
    ['?sim=1&lang=fr', null],
    ['?firmware=release', { kind: 'release' }],
    ['?firmware=dev', { kind: 'dev' }],
    ['?firmware=master', { kind: 'dev' }],
    ['?firmware=file', { kind: 'file' }],
    ['?firmware=v0.4.1', { kind: 'past', version: 'v0.4.1' }],
    ['?firmware=ci', { kind: 'ci', repo: '', ref: '' }],
    ['?repo=sp5wwp/OpenRTX&branch=c62/tetra', { kind: 'ci', repo: 'sp5wwp/OpenRTX', ref: 'c62/tetra' }],
    ['?repo=sp5wwp%2FOpenRTX&branch=c62%2Ftetra', { kind: 'ci', repo: 'sp5wwp/OpenRTX', ref: 'c62/tetra' }],
    ['?branch=sp5wwp:c62/tetra', { kind: 'ci', repo: '', ref: 'sp5wwp:c62/tetra' }],
    ['?pr=588', { kind: 'ci', repo: '', ref: '#588' }],
    ['?pr=%23588&branch=ignored', { kind: 'ci', repo: '', ref: '#588' }],
    // A repository or a branch decides, whatever `firmware` says beside it.
    ['?firmware=release&repo=a/b', { kind: 'ci', repo: 'a/b', ref: '' }],
  ])('%j', (search, link) => expect(readFirmwareLink(search)).toEqual(link));
});

describe('writeFirmwareLink', () => {
  it('writes each choice so that it reads back the same', () => {
    const links: FirmwareLink[] = [
      { kind: 'release' },
      { kind: 'dev' },
      { kind: 'file' },
      { kind: 'past', version: 'v0.4.1' },
      { kind: 'ci', repo: '', ref: '' },
      { kind: 'ci', repo: 'sp5wwp/OpenRTX', ref: 'c62/tetra' },
      { kind: 'ci', repo: '', ref: '#588' },
      { kind: 'ci', repo: 'a/b', ref: 'owner:fix/x y' },
    ];
    for (const link of links) expect(readFirmwareLink(writeFirmwareLink('', link))).toEqual(link);
  });

  it('keeps a branch readable and the rest of the address as it was', () => {
    expect(
      writeFirmwareLink('?sim=1&firmware=dev', { kind: 'ci', repo: 'sp5wwp/OpenRTX', ref: 'c62/tetra' }),
    ).toBe('?sim=1&repo=sp5wwp/OpenRTX&branch=c62/tetra');
    expect(writeFirmwareLink('?repo=a/b&branch=x&sim=1', null)).toBe('?sim=1');
    expect(writeFirmwareLink('?pr=5', null)).toBe('');
  });
});
