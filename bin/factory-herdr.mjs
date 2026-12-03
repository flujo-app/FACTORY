#!/usr/bin/env node
import { existsSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { herdrPane } from '../src/herdr.mjs';
import { fleetObserver, followFleet, followWorker, showWorkerInHerdr, tailFile } from '../src/herdr-follow.mjs';
import { LocalWorkers } from '../src/local-workers.mjs';

const usage = `Usage: factory-herdr <command>   (run it inside a herdr pane: https://herdr.dev)

  team <board.sqlite>          opens a pane for every worker started from this board (by your agent or
                               factory.workers.start), in a "FACTORY team" tab. Workers that Claude Code
                               starts from inside herdr get their pane by themselves; with Codex, run this
                               again after it starts more.
  fleet <fleet folder> [--every <seconds>] [--observe docker|cloud|sprites] [--sprites-token <file>]
        [--flujo-cloud <folder>]
                               shows every agent of a Docker or cloud fleet, one pane each, one tab per
                               machine. It follows the fleet's folder, which fleet.observe() and
                               fleet.supervise() keep up to date; --observe lets it ask the fleet itself,
                               for when nothing else watches it. --observe cloud needs the installed
                               flujo-cloud folder (--flujo-cloud, or FACTORY_FLUJO_CLOUD_PATH) and Fly access
                               (flyctl's login or FLY_API_TOKEN). Stop it with Ctrl+C or q.
  worker <board.sqlite> <agent>  follows one worker in this pane (the team panes run this).
  tail <file>                  prints a file as it grows (the fleet panes run this).
`;
const [command, ...words] = process.argv.slice(2);
const controller = new AbortController();
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => controller.abort());
/**
 * Ctrl+C typed into a herdr pane on Windows reaches no Node program as a signal, so a follower in a terminal reads
 * its own keys: Ctrl+C or q stops it (on every system alike). Returns the undo.
 */
function stopOnKeys() {
  if (!process.stdin.isTTY) return () => {};
  try { process.stdin.setRawMode(true); } catch { return () => {}; }
  const onKeys = data => { const keys = data.toString('utf8'); if (keys.includes('\u0003') || /^[qQ]$/.test(keys.trim())) controller.abort(); };
  process.stdin.on('data', onKeys).resume();
  return () => { process.stdin.off('data', onKeys); try { process.stdin.setRawMode(false); } catch {} process.stdin.pause(); };
}
const following = async run => { const undo = stopOnKeys(); try { await run(); } finally { undo(); } process.exit(process.exitCode ?? 0); };
const flag = name => { const index = words.indexOf(name); if (index === -1) return undefined; const [, value] = words.splice(index, 2); return value; };
const fail = message => { process.stderr.write(message + '\n'); process.exitCode = 1; };

if (!command || command === '--help' || command === 'help') process.stdout.write(usage);
else if (command === 'tail') await following(() => tailFile({ file: words[0], signal: controller.signal }));
else if (command === 'worker') {
  if (words.length < 2) fail('Usage: factory-herdr worker <board.sqlite> <agent>');
  else await following(() => followWorker({ database: words[0], agentId: words[1], signal: controller.signal }));
} else if (command === 'team') {
  if (!words[0]) fail('Usage: factory-herdr team <board.sqlite>');
  else if (!herdrPane(process.env)) fail('Run this inside a herdr pane.');
  else {
    const database = resolve(words[0]);
    const workers = new LocalWorkers(database).list({ lines: 1 });
    if (!workers.length) process.stdout.write('No worker was started from this board yet. Workers that Claude Code starts from inside herdr get their pane by themselves; with Codex, run this again once it has started them.\n');
    for (const worker of workers) {
      if (!worker.agentId) continue;
      const paneId = await showWorkerInHerdr({ database, agentId: worker.agentId, cwd: worker.cwd });
      process.stdout.write(`${worker.agentId} (${worker.state}): ${paneId ? `pane ${paneId}` : 'no pane yet (herdr did not answer, or the agent\'s pane runs another program now: close that pane to get a new one)'}\n`);
    }
  }
} else if (command === 'fleet') {
  const every = Number(flag('--every') ?? 5), kind = flag('--observe'), tokenFile = flag('--sprites-token'), flujoCloud = flag('--flujo-cloud');
  const directory = words[0] && resolve(words[0]);
  const absolute = file => file && (isAbsolute(file) ? file : resolve(file));
  if (!directory) fail('Usage: factory-herdr fleet <fleet folder> [--every <seconds>] [--observe docker|cloud|sprites] [--flujo-cloud <folder>]');
  else if (!Number.isFinite(every) || every < 1) fail('--every needs a number of seconds, 1 or more.');
  else if (kind && !['docker', 'cloud', 'sprites'].includes(kind)) fail('--observe is docker, cloud or sprites.');
  else if (!existsSync(directory)) fail(`There is no fleet folder at ${directory}.`);
  else if (!herdrPane(process.env)) fail('Run this inside a herdr pane: it opens one pane per fleet agent.');
  else {
    // The fleet object is made when the follower first asks, and again while the fleet's journal was still incomplete.
    const sdk = kind && await import('../src/public-sdk.mjs');
    const observe = kind && fleetObserver(() => kind === 'docker' ? new sdk.FactoryDockerLiteFleet({ directory })
      : kind === 'sprites' ? new sdk.FactorySpriteLiteFleet({ directory, tokenFile: absolute(tokenFile) })
        : new sdk.FactoryCloudLiteFleet({ directory, flujoCloudPath: absolute(flujoCloud) ?? process.env.FACTORY_FLUJO_CLOUD_PATH }));
    await following(async () => {
      try { await followFleet({ directory, intervalMs: every * 1000, signal: controller.signal, observe: observe || undefined }); }
      finally { await observe?.disconnect(); }
    });
  }
} else fail(usage);
