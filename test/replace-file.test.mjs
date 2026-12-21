import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { replaceFile } from '../src/cloud-lite/replace-file.mjs';
import { FactoryCloudLiteFleet } from '../src/cloud-lite/fleet.mjs';
import { tempDir } from './support/temp-dir.mjs';

const busy = (code = 'EPERM') => Object.assign(new Error(`${code}: operation not permitted, rename`), { code, syscall: 'rename', path: 'a.next', dest: 'a' });

function files() {
  const directory = tempDir('factory-replace-');
  const file = join(directory, 'observation.json'), temporary = `${file}.1234.next`;
  writeFileSync(file, 'old'); writeFileSync(temporary, 'new');
  return { directory, file, temporary };
}

test('a replacement that Windows refuses a few times is tried again until it goes through', () => {
  const { directory, file, temporary } = files();
  for (const code of ['EPERM', 'EACCES', 'EBUSY']) {
    writeFileSync(temporary, `new ${code}`);
    let attempts = 0;
    replaceFile(temporary, file, { platform: 'win32', rename: (from, to) => { if (++attempts <= 3) throw busy(code); renameSync(from, to); } });
    assert.equal(attempts, 4);
    assert.equal(readFileSync(file, 'utf8'), `new ${code}`);
  }
  assert.deepEqual(readdirSync(directory), ['observation.json']);
});

test('a replacement that keeps failing leaves no temporary file and throws the error', () => {
  const { directory, file, temporary } = files();
  let attempts = 0;
  const started = Date.now();
  assert.throws(() => replaceFile(temporary, file, { platform: 'win32', budgetMs: 200, rename: () => { attempts++; throw busy(); } }), { code: 'EPERM' });
  assert.ok(attempts > 3, `tried ${attempts} times`);
  assert.ok(Date.now() - started < 2000, 'the retries stay within a short time');
  assert.deepEqual(readdirSync(directory), ['observation.json']);
  assert.equal(readFileSync(file, 'utf8'), 'old');
});

test('other errors, and busy errors off Windows, are not tried again', () => {
  for (const [platform, error] of [['linux', busy()], ['win32', Object.assign(new Error('missing'), { code: 'ENOENT' })]]) {
    const { directory, file, temporary } = files();
    let attempts = 0;
    assert.throws(() => replaceFile(temporary, file, { platform, rename: () => { attempts++; throw error; } }), { code: error.code });
    assert.equal(attempts, 1);
    assert.deepEqual(readdirSync(directory), ['observation.json']);
  }
});

test('on Windows, a file another process is reading is still replaced', { skip: process.platform !== 'win32' && 'Windows only' }, async () => {
  const { file, temporary } = files();
  // A stand-in reader holds the file open for a moment, as `factory-herdr fleet` does while it reads.
  const reader = spawn(process.execPath, ['-e', `const fs=require('node:fs');const fd=fs.openSync(${JSON.stringify(file)},'r');process.stdout.write('open\\n');setTimeout(()=>fs.closeSync(fd),300);`], { stdio: ['ignore', 'pipe', 'inherit'] });
  await once(reader.stdout, 'data');
  replaceFile(temporary, file);
  await once(reader, 'exit');
  assert.equal(readFileSync(file, 'utf8'), 'new');
});

function supervisedFleet(observe, plan = {}) {
  const events = [];
  const fleet = new FactoryCloudLiteFleet({ directory: tempDir('factory-supervise-'), onEvent: event => events.push(event) });
  fleet.state = { plan: { runId: 'r1', app: 'x', collection: { kind: 'x' }, ...plan }, operations: {}, machines: [] };
  fleet.observe = observe;
  fleet.verifiedShutdown = async () => ({ status: 'stopped' });
  return { fleet, events };
}

test('supervise() records a failed observation write and observes again at the next interval', async () => {
  let calls = 0;
  const { fleet, events } = supervisedFleet(async () => { if (++calls === 1) throw busy(); return { done: true }; });
  const result = await fleet.supervise({ shouldStop: snapshot => snapshot.done, intervalMs: 1000, platform: 'win32' });
  assert.equal(result.status, 'stopped');
  assert.equal(calls, 2);
  assert.deepEqual(events.map(event => event.type), ['observe.failed']);
  assert.equal(events[0].body.code, 'EPERM');
});

test('supervise() still keeps the shutdown deadline when the observation write fails', async () => {
  let calls = 0;
  const { fleet } = supervisedFleet(async () => { calls++; throw busy(); }, { shutdown: { deadlineUtc: new Date(Date.now() - 1000).toISOString() } });
  assert.equal((await fleet.supervise({ intervalMs: 1000, platform: 'win32' })).status, 'stopped');
  assert.equal(calls, 0, 'the deadline is checked before anything is read');
});

test('supervise() ends on a permission error that lasts, and on any permission error outside Windows', async () => {
  let calls = 0;
  const lasting = supervisedFleet(async () => { calls++; throw busy('EACCES'); });
  await assert.rejects(lasting.fleet.supervise({ shouldStop: () => false, intervalMs: 1000, platform: 'win32' }), { code: 'EACCES' });
  assert.equal(calls, 4, 'three rounds are given, then it ends');
  assert.equal(lasting.events.length, 3);
  const linux = supervisedFleet(async () => { throw busy(); });
  await assert.rejects(linux.fleet.supervise({ shouldStop: () => false, intervalMs: 1000, platform: 'linux' }), { code: 'EPERM' });
  assert.deepEqual(linux.events, []);
});

test('supervise() still ends on an error that is not about a local file', async () => {
  const { fleet } = supervisedFleet(async () => { throw new Error('Coordinator returned an invalid bounded trace page.'); });
  await assert.rejects(fleet.supervise({ shouldStop: () => false, intervalMs: 1000 }), /invalid bounded trace page/);
});

test('supervise() still ends on a file problem that does not clear by itself: a missing journal or a full disk', async () => {
  for (const code of ['ENOENT', 'ENOSPC']) {
    const { fleet, events } = supervisedFleet(async () => { throw Object.assign(new Error(`${code}: fleet.json`), { code, syscall: code === 'ENOENT' ? 'open' : 'write', path: 'fleet.json' }); });
    await assert.rejects(fleet.supervise({ shouldStop: () => false, intervalMs: 1000 }), { code });
    assert.deepEqual(events, [], code);
  }
});
