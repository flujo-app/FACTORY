/**
 * Whether a process of the group that `pid` leads is still running. The worker programs lead their own group, so the
 * commands an agent started (dev servers, test watchers) belong to it and can outlive the program itself. Windows has no
 * process groups: there the answer is always false.
 */
export function groupAlive(pid, platform = process.platform) {
  if (!pid || platform === 'win32') return false;
  try { process.kill(-pid, 0); return true; } catch (error) { return error.code === 'EPERM'; }
}
