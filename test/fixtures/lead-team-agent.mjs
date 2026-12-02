// Stands in for `claude -p` in test/lead-team.test.mjs. Each run is one turn of one agent of a lead's team:
// it reads who it is and which board from its --mcp-config, the way a real worker's factory_* tools know,
// and does on the job board what the built-in instructions ask of its role. Nothing here calls a model.
import { existsSync, writeFileSync } from 'node:fs';
import { callLocalWorkflowTool } from '../../src/workflows/local.mjs';

const [database, , actor] = JSON.parse(process.argv.at(-1)).mcpServers.factory.args.slice(-3);
const call = (name, args) => callLocalWorkflowTool(database, name, args, { actor });
const say = text => process.stdout.write(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text }] } }) + '\n');
const sleep = ms => new Promise(done => setTimeout(done, ms));
const chapters = Array.from({ length: 8 }, (_, index) => index + 1);
const policy = { mode: 'review-only', reason: 'The reviewer reads it.' };

// One builder's first turn ends with an error, like a passing usage limit: the runner tries again after a pause.
if (actor === process.env.LEAD_TEAM_FLAKY && !existsSync('failed-once')) {
  writeFileSync('failed-once', '');
  say('Usage limit reached.');
  process.exit(1);
}

const { actions } = await call('factory_workflow', { action: 'next' });
if (!actions.length) say('Nothing for me right now.');
for (const { taskId, action, candidateId } of actions) {
  say(`${action} ${taskId}`);
  if (action === 'review') {
    // The first hand-in of chapter 3 is sent back with a finding; everything else is accepted.
    const sendBack = candidateId === 'chapter3-v1';
    await call('factory_review', { candidateId, accepted: !sendBack, rationale: sendBack ? 'It has no title.' : 'It meets the acceptance text.',
      ...(sendBack ? { findings: [{ id: 'title', requirement: 'A short chapter with a title', description: 'The chapter has no title.' }] } : {}) });
  } else if (actor === 'lead' && action === 'claim') {
    // The lead plans for a moment, so the builders' first turns find nothing assigned to them yet.
    await sleep(800);
    await call('factory_workflow', { action: 'claim', taskId });
    for (const n of chapters) await call('factory_assign', { taskId: `chapter${n}`, assignee: `b${n}`, parentTask: taskId,
      problem: `Write chapter ${n} of the book`, acceptance: 'A short chapter with a title', verificationPolicy: policy });
  } else if (action === 'integrate') {
    const parts = [];
    for (const n of chapters) {
      const child = await call('factory_workflow', { action: 'get', taskId: `chapter${n}` });
      parts.push((await call('factory_candidate_files', { candidateId: child.candidate.id, path: `chapter${n}.md` })).text);
    }
    writeFileSync('book.md', parts.join('\n'));
    await call('factory_submit_workspace', { taskId, submissionId: `${taskId}-v1`, paths: ['book.md'], summary: 'The whole book.' });
  } else if (action === 'claim' || action === 'revise') {
    // A builder: claim, write its chapter, hand it in. Sent back, it fixes the finding and hands in again
    // with a new submissionId, exactly as its instructions say (no separate step to reopen the task).
    const n = taskId.replace('chapter', '');
    if (action === 'claim') await call('factory_workflow', { action: 'claim', taskId });
    const titled = action === 'revise' || n !== '3';
    writeFileSync(`chapter${n}.md`, `${titled ? `# Chapter ${n}\n\n` : ''}Chapter ${n} was written by ${actor}.\n`);
    const round = action === 'revise' ? 2 : 1;
    await call('factory_submit_workspace', { taskId, submissionId: `${taskId}-v${round}`, paths: [`chapter${n}.md`], summary: `Chapter ${n}.`,
      ...(action === 'revise' ? { resolvedFindings: ['title'] } : {}) });
  }
}
