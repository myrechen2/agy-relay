import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { defaultWorkspaceRoot, isInside, pathWarnings, sessionDirName } from '../../../src/guard/index.js';

describe('defaultWorkspaceRoot', () => {
  it('uses %LOCALAPPDATA% on Windows', () => {
    const root = defaultWorkspaceRoot({
      platform: 'win32',
      env: { LOCALAPPDATA: 'C:\\Users\\dev\\AppData\\Local' },
      homedir: 'C:\\Users\\dev',
    });
    expect(root).toBe('C:\\Users\\dev\\AppData\\Local\\agy-relay\\ws');
  });

  it('falls back to the home dir on Windows without LOCALAPPDATA', () => {
    const root = defaultWorkspaceRoot({ platform: 'win32', env: {}, homedir: 'C:\\Users\\dev' });
    expect(root).toBe('C:\\Users\\dev\\AppData\\Local\\agy-relay\\ws');
  });

  it('uses XDG_CACHE_HOME or ~/.cache elsewhere', () => {
    expect(defaultWorkspaceRoot({ platform: 'linux', env: { XDG_CACHE_HOME: '/c' }, homedir: '/h' })).toBe(
      '/c/agy-relay/ws',
    );
    expect(defaultWorkspaceRoot({ platform: 'darwin', env: {}, homedir: '/h' })).toBe(
      '/h/.cache/agy-relay/ws',
    );
  });
});

describe('sessionDirName', () => {
  it('keeps plain UUIDs as they are', () => {
    const k = '019b2c3e-7a1f-7c00-9a39-3b1b8f2d4e11';
    expect(sessionDirName(k)).toBe(k);
  });

  it.each(['../../etc', '..', '.', 'a/b\\c', 'C:\\x', 'has space', '会话', '', 'x'.repeat(200)])(
    'makes %j safe and distinct',
    (key) => {
      const name = sessionDirName(key);
      expect(name).toMatch(/^[A-Za-z0-9_-]{1,48}$/);
      expect(name).not.toBe(sessionDirName(key + '!'));
    },
  );

  it('never maps two different keys to the same name', () => {
    expect(sessionDirName('a/b')).not.toBe(sessionDirName('a_b'));
    expect(sessionDirName('a b')).not.toBe(sessionDirName('a/b'));
  });
});

describe('isInside', () => {
  it('handles posix paths', () => {
    const api = path.posix;
    expect(isInside('/r', '/r/a/b', { pathApi: api })).toBe(true);
    expect(isInside('/r', '/r', { pathApi: api })).toBe(false);
    expect(isInside('/r', '/r', { pathApi: api, allowEqual: true })).toBe(true);
    expect(isInside('/r', '/r/../x', { pathApi: api })).toBe(false);
    expect(isInside('/r', '/rx/a', { pathApi: api })).toBe(false);
  });

  it('handles Windows paths case-insensitively and across drives', () => {
    const api = path.win32;
    expect(isInside('C:\\Ws', 'c:\\ws\\s1\\img.png', { pathApi: api })).toBe(true);
    expect(isInside('C:\\Ws', 'D:\\ws\\s1', { pathApi: api })).toBe(false);
    expect(isInside('C:\\Ws', 'C:\\Users\\dev\\repo', { pathApi: api })).toBe(false);
  });
});

describe('pathWarnings', () => {
  it('flags spaces and non-ASCII', () => {
    expect(pathWarnings('C:\\Users\\dev\\ws')).toEqual([]);
    expect(pathWarnings('C:\\Users\\张三\\My ws')).toHaveLength(2);
  });
});
