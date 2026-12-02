import { renameSync, rmSync } from 'node:fs';

// Windows refuses to replace a file while another process has it open, even for the moment a
// reader such as `factory-herdr fleet` takes to read observation.json (or a virus scanner looks at
// it). Those holds are short, so a few quick tries get through where one try would fail.
const BUSY = new Set(['EPERM', 'EACCES', 'EBUSY']);
const pause = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/**
 * Replaces `file` with the finished `temporary` file in one step. On Windows a busy target is tried
 * again with a short backoff for about `budgetMs`; on final failure the temporary file is removed,
 * so no `.next` file is left behind, and the error is thrown.
 */
export function replaceFile(temporary, file, { budgetMs = 1500, platform = process.platform, rename = renameSync } = {}) {
  const started = Date.now();
  for (let attempt = 0; ; attempt++) {
    try { return rename(temporary, file); }
    catch (error) {
      if (platform === 'win32' && BUSY.has(error.code) && Date.now() - started < budgetMs) { pause(Math.min(100, 2 ** attempt)); continue; }
      try { rmSync(temporary, { force: true }); } catch { /* The replacement error is the one to report. */ }
      throw error;
    }
  }
}
