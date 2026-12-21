import { existsSync, readFileSync } from 'node:fs';

/** Whether process `pid` still runs on Linux. A killed process nobody has reaped yet (a zombie) counts as ended. */
export function processAlive(pid) {
  const stat = `/proc/${pid}/stat`;
  if (!existsSync(stat)) return false;
  try { return readFileSync(stat, 'utf8').split(') ').at(-1)[0] !== 'Z'; } catch { return false; }
}
