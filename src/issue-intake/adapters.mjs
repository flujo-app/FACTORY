// The outside world of issue intake, each behind a small interface so tests (and apps with other hosts) can swap it:
// GitHub through the `gh` command, the team board through a FACTORY fleet, a git clone for building PR branches,
// shared claims between fleets, and where the intake keeps its own records.
import { execFile } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { writeFileAtomic } from '../work-parts/ledger.mjs';
import { numstatLines } from './rules.mjs';

/** Runs a command without a shell; a failure carries the end of its output. */
export function runCommand(command, args, { cwd, env, timeoutMs = 120000, input } = {}) {
  return new Promise((resolve, reject) => {
    const child = execFile(command, args, { cwd, env: env ?? process.env, timeout: timeoutMs, maxBuffer: 32 * 1024 * 1024, encoding: 'utf8', windowsHide: true },
      (error, stdout, stderr) => {
        if (!error) return resolve(stdout);
        const output = `${stdout ?? ''}${stderr ?? ''}`.slice(-2000);
        reject(Object.assign(new Error(`${command} ${args.slice(0, 3).join(' ')} failed: ${output || error.message}`), { output }));
      });
    if (input !== undefined) child.stdin.end(input);
  });
}

/**
 * GitHub through the `gh` command line, for one repository. `run(args, options)` may be replaced (tests, another
 * host); it gets gh's arguments and returns its output.
 */
export function githubCli({ repo, run = (args, options) => runCommand('gh', args, options), adminMerge = false, statusContext = 'factory-ci', ciWorkflows = null } = {}) {
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo ?? '')) throw new TypeError('githubCli needs repo as "owner/name".');
  const json = async (args, options) => JSON.parse(await run(args, options) || 'null');
  return {
    repo,
    listIssues: ({ label, limit }) => json(['issue', 'list', '-R', repo, '--label', label, '--state', 'open', '--limit', String(limit), '--json', 'number,title,body,url']),
    viewIssue: number => json(['issue', 'view', String(number), '-R', repo, '--json', 'state,labels']).then(i => ({ state: i.state, labels: (i.labels ?? []).map(l => l.name) })),
    listOpenPrs: () => json(['pr', 'list', '-R', repo, '--state', 'open', '--limit', '1000', '--json', 'number,headRefName']).then(prs => prs.map(pr => ({ number: pr.number, branch: pr.headRefName }))),
    viewPr: number => json(['pr', 'view', String(number), '-R', repo, '--json', 'state,mergeable,headRefOid']).then(pr => ({ state: pr.state, mergeable: pr.mergeable, head: pr.headRefOid })),
    async createPr({ branch, base, title, body, labels = [], draft = false }) {
      const url = (await run(['pr', 'create', '-R', repo, '--head', branch, '--base', base, '--title', title, '--body-file', '-', ...labels.flatMap(l => ['--label', l]), ...(draft ? ['--draft'] : [])], { input: body })).trim();
      return { number: Number(url.split('/').at(-1)), url };
    },
    async mergePr(number, sha) {
      const args = ['pr', 'merge', String(number), '-R', repo, '--squash', '--delete-branch', '--match-head-commit', sha];
      try { await run(args); } catch (error) { if (!adminMerge) throw error; await run([...args, '--admin']); }
    },
    closePr: (number, comment) => run(['pr', 'close', String(number), '-R', repo, '--delete-branch', ...(comment ? ['--comment', comment] : [])]),
    comment: (number, body) => run(['issue', 'comment', String(number), '-R', repo, '--body-file', '-'], { input: body }),
    labels: (number, { add = [], remove = [] }) => run(['issue', 'edit', String(number), '-R', repo, ...add.flatMap(l => ['--add-label', l]), ...remove.flatMap(l => ['--remove-label', l])]),
    closeIssue: (number, comment) => run(['issue', 'close', String(number), '-R', repo, '--reason', 'completed', '--comment', comment]),
    setStatus: (sha, state, description) => run(['api', `repos/${repo}/statuses/${sha}`, '-f', `state=${state}`, '-f', `context=${statusContext}`, '-f', `description=${String(description).slice(0, 139)}`]),
    /** GitHub Actions on a commit: wait while one runs (or while expected runs have not registered yet); a failed job that ran steps fails it. */
    async checks(sha, { openedAt, now = Date.now(), minWaitMs = 30000 } = {}) {
      const runs = ((await json(['api', `repos/${repo}/actions/runs?head_sha=${sha}&per_page=50`]))?.workflow_runs ?? [])
        .filter(r => !ciWorkflows || ciWorkflows.includes(r.name));
      if (!runs.length) {
        if (Array.isArray(ciWorkflows) && ciWorkflows.length) return { ok: false, wait: true };
        const opened = openedAt ? Date.parse(openedAt) : NaN;
        if (Number.isFinite(opened) && minWaitMs > 0 && now - opened < minWaitMs) return { ok: false, wait: true };
        return { ok: true };
      }
      if (Array.isArray(ciWorkflows) && ciWorkflows.length) {
        const seen = new Set(runs.map(r => r.name));
        if (ciWorkflows.some(name => !seen.has(name))) return { ok: false, wait: true };
      }
      for (const r of runs) {
        if (r.status !== 'completed') return { ok: false, wait: true };
        if (['success', 'skipped', 'neutral'].includes(r.conclusion)) continue;
        const jobs = (await json(['api', `repos/${repo}/actions/runs/${r.id}/jobs`]))?.jobs ?? [];
        if (jobs.some(j => ['failure', 'timed_out', 'cancelled'].includes(j.conclusion) && (j.steps ?? []).length)) return { ok: false, reason: `GitHub CI failed: ${r.html_url}` };
      }
      return { ok: true };
    },
  };
}

/**
 * The team board of a FACTORY fleet (FactoryCloudLiteFleet or anything with request() and command()). Board tools
 * go through the operator workflow route; messages to agents are operator commands, which start a fresh turn.
 */
export function fleetBoard(fleet) {
  const tool = (name, args) => fleet.request('/operator/workflow', { name, arguments: args });
  return {
    assign: args => tool('factory_assign', args),
    pause: taskId => tool('factory_workflow', { action: 'pause', taskId, paused: true }),
    async rejections(taskId) { return (await tool('factory_workflow_events', { taskId, types: ['revision_required'], limit: 50 }))?.events?.length ?? 0; },
    async candidateFiles(candidateId) {
      const files = []; let after = 0;
      for (;;) { const page = await tool('factory_candidate_files', { candidateId, after }); files.push(...(page.files ?? [])); if (page.next == null) break; after = page.next; }
      return files;
    },
    async readFile(candidateId, path) {
      const parts = []; let offset = 0;
      for (;;) { const chunk = await tool('factory_candidate_files', { candidateId, path, offset, length: 65536 }); parts.push(Buffer.from(chunk.base64, 'base64')); if (chunk.done) break; offset = chunk.nextOffset; }
      return Buffer.concat(parts).toString('utf8');
    },
    message: (agent, { id, text }) => fleet.command(agent, { id, action: 'message', message: text }),
  };
}

/**
 * Builds PR branches in worktrees of a local clone. stage() applies a hand-in patch to the base, unstages hand-in
 * files, and returns what changed; commit() then commits and pushes the branch. Every worktree is removed again.
 */
export function gitWorkspace({ clone, workRoot, remote = 'origin', base = 'main', run = (cwd, args, options) => runCommand('git', args, { cwd, timeoutMs: 300000, ...options }) } = {}) {
  if (!clone || !workRoot) throw new TypeError('gitWorkspace needs clone and workRoot.');
  return {
    base,
    async stage({ branch, patch, isHandIn }) {
      const name = branch.replace(/[^a-z0-9-]/gi, '-');
      const work = join(workRoot, name), patchFile = join(workRoot, `${name}.patch`);
      mkdirSync(workRoot, { recursive: true });
      rmSync(work, { recursive: true, force: true });
      await run(clone, ['fetch', '-q', remote, base]);
      await run(clone, ['worktree', 'prune']);
      await run(clone, ['worktree', 'add', '-q', '-B', branch, work, `${remote}/${base}`]);
      const discard = async () => { await run(clone, ['worktree', 'remove', '--force', work]).catch(() => {}); rmSync(patchFile, { force: true }); };
      try {
        writeFileSync(patchFile, patch, { mode: 0o600 });
        try { await run(work, ['apply', '--3way', '--index', '--whitespace=nowarn', patchFile]); }
        catch (error) { await discard(); return { status: 'conflict', detail: String(error.output ?? error.message).slice(-600) }; }
        const staged = (await run(work, ['diff', '--cached', '--name-only'])).split('\n').map(s => s.trim()).filter(Boolean);
        const handIn = staged.filter(isHandIn);
        if (handIn.length) await run(work, ['reset', '-q', '--', ...handIn]);
        const changed = staged.filter(p => !isHandIn(p));
        const lines = numstatLines(await run(work, ['diff', '--cached', '--numstat']));
        return { status: 'ok', changed, lines, discard,
          async commit(title, message) {
            await run(work, ['-c', 'commit.gpgsign=false', 'commit', '-q', '-m', title, '-m', message]);
            await run(work, ['push', '-q', '-f', '-u', remote, branch]);
            return (await run(work, ['rev-parse', 'HEAD'])).trim();
          } };
      } catch (error) { await discard(); throw error; }
    },
  };
}

/**
 * Shared claims between fleets through files: each fleet writes its own claims file and reads the others'. A file
 * older than maxAgeMs belongs to a stopped fleet and counts for nothing. Any store with publish() and read() works
 * (a shared database, an object store).
 */
export function fileClaims({ file, peerFiles = [], maxAgeMs = 15 * 60000, now = () => Date.now() } = {}) {
  return {
    publish(claims) {
      if (!file) return;
      mkdirSync(dirname(file), { recursive: true });
      writeFileAtomic(file, `${JSON.stringify({ at: new Date(now()).toISOString(), pieces: claims })}\n`);
    },
    read() {
      const peers = new Map();
      for (const peerFile of peerFiles) {
        let peer; try { peer = JSON.parse(readFileSync(peerFile, 'utf8')); } catch { continue; }
        if (!peer || now() - Date.parse(peer.at ?? 0) > maxAgeMs) continue;
        for (const [key, status] of Object.entries(peer.pieces ?? {})) peers.set(key, status);
      }
      return peers;
    },
  };
}
export const noClaims = () => ({ publish() {}, read: () => new Map() });

/** The intake's records in one JSON file, written atomically. */
export function fileStateStore(file) {
  return {
    read() { try { return JSON.parse(readFileSync(file, 'utf8')); } catch (error) { if (error.code === 'ENOENT') return null; throw error; } },
    write(state) { mkdirSync(dirname(file), { recursive: true }); writeFileAtomic(file, `${JSON.stringify(state, null, 1)}\n`); },
  };
}
export function memoryStateStore(initial = null) {
  let value = initial ? structuredClone(initial) : null;
  return { read: () => (value ? structuredClone(value) : null), write: state => { value = structuredClone(state); } };
}
