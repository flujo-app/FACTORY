// Stands in for `claude -p` or `codex exec` in the local worker tests: records how it was started,
// prints a few JSON lines like the real program, then exits or keeps running.
import { writeFileSync } from 'node:fs';

const args = process.argv.slice(2);
writeFileSync(process.env.FAKE_WORKER_OUT, JSON.stringify({ args, cwd: process.cwd(),
  env: Object.fromEntries(Object.entries(process.env).filter(([name]) => /^(CLAUDE|ANTHROPIC_|CODEX_HOME$)|OAUTH/i.test(name))) }));
const say = value => process.stdout.write(JSON.stringify(value) + '\n');
say({ type: 'system', subtype: 'init' });
say({ type: 'assistant', message: { content: [{ type: 'text', text: 'Looking at the board.' }, { type: 'tool_use', name: 'mcp__factory__factory_workflow', input: { action: 'next' } }] } });
if (process.env.FAKE_WORKER_WAIT) setInterval(() => {}, 1000);
else {
  say({ type: 'result', subtype: 'success', is_error: false, result: 'Handed in page-v1.' });
  process.exitCode = Number(process.env.FAKE_WORKER_EXIT ?? 0);
}
