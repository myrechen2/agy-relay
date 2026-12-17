import { describe, expect, it } from 'vitest';
import { AGY_DISABLE_AUTO_UPDATE, agyEnv } from '../../src/backend/process.js';

describe('agyEnv', () => {
  it('turns off the agy background updater on Windows (its detached helper flashes a console window)', () => {
    const env = agyEnv({ EXTRA: '1' }, { PATH: 'C:\\bin' }, 'win32');
    expect(env).toEqual({ PATH: 'C:\\bin', EXTRA: '1', [AGY_DISABLE_AUTO_UPDATE]: 'true' });
  });

  it('keeps a value the user set, in any letter case', () => {
    expect(agyEnv(undefined, { AGY_CLI_DISABLE_AUTO_UPDATE: 'false' }, 'win32')).toEqual({
      AGY_CLI_DISABLE_AUTO_UPDATE: 'false',
    });
    expect(agyEnv(undefined, { agy_cli_disable_auto_update: 'false' }, 'win32')).toEqual({
      agy_cli_disable_auto_update: 'false',
    });
    expect(agyEnv({ AGY_CLI_DISABLE_AUTO_UPDATE: 'false' }, {}, 'win32')).toEqual({
      AGY_CLI_DISABLE_AUTO_UPDATE: 'false',
    });
  });

  it('changes nothing on other platforms', () => {
    expect(agyEnv({ EXTRA: '1' }, { PATH: '/usr/bin' }, 'linux')).toEqual({ PATH: '/usr/bin', EXTRA: '1' });
    expect(agyEnv(undefined, {}, 'darwin')).toEqual({});
  });

  it('defaults to process.env', () => {
    const env = agyEnv(undefined);
    expect(env.PATH ?? env.Path).toBe(process.env.PATH);
  });
});
