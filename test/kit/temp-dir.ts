/**
 * Removes a test temp dir. On Windows a killed process tree (taskkill /T /F, the .cmd wrapper, fake-agy's
 * grandchild) can hold its cwd for a moment after the pids are gone, so rmdir fails with EBUSY/EPERM.
 * Retry for several seconds; if Windows still holds it, leave it to the OS temp cleanup rather than fail a
 * test whose assertions already passed.
 */
import { rm } from 'node:fs/promises';

const WINDOWS_LOCK_CODES = new Set(['EBUSY', 'EPERM', 'ENOTEMPTY']);

export async function removeTempDir(dir: string): Promise<void> {
  try {
    // Node backs off linearly: 100, 200, ... 1000 ms, about 5.5 s in total.
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code ?? '';
    if (process.platform === 'win32' && WINDOWS_LOCK_CODES.has(code)) {
      console.warn(`test cleanup: ${dir} still locked (${code}); leaving it to the OS temp cleanup`);
      return;
    }
    throw err;
  }
}
