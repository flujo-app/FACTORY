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

// LEAD_TEAM_IDLE names an agent whose first turn with work waiting ends without doing it, as a program that gave up
// after a tool error does: the runner has to offer that work again.
const { actions } = await call('factory_workflow', { action: 'next' });
if (actions.length && actor === process.env.LEAD_TEAM_IDLE && !existsSync('skipped-once')) {
  writeFileSync('skipped-once', '');
  say('Something went wrong with a tool; stopping here.');
  process.exit(0);
}
if (!actions.length) say('Nothing for me right now.');
const childrenOf = async taskId => (await call('factory_workflow', { action: 'list' })).tasks.filter(task => task.parentTask === taskId)
  .sort((a, b) => Number(a.taskId.replace('chapter', '')) - Number(b.taskId.replace('chapter', '')));
for (const { taskId, action, candidateId } of actions) {
  say(`${action} ${taskId}`);
  if (action === 'review') {
    // The first hand-in of chapter 3 is sent back with a finding, and with LEAD_TEAM_REDO the first whole book too
    // (it needs a ninth chapter); everything else is accepted.
    const book = candidateId === 'book-v1' && process.env.LEAD_TEAM_REDO;
    const sendBack = candidateId === 'chapter3-v1' || book;
    const finding = book ? { id: 'epilogue', requirement: 'Eight chapters, each with a title, in one file', description: 'The book needs a closing chapter.' }
      : { id: 'title', requirement: 'A short chapter with a title', description: 'The chapter has no title.' };
    await call('factory_review', { candidateId, accepted: !sendBack, rationale: sendBack ? finding.description : 'It meets the acceptance text.',
      ...(sendBack ? { findings: [finding] } : {}) });
  } else if (actor === 'lead' && action === 'revise' && !(await childrenOf(taskId)).some(task => task.taskId === 'chapter9')) {
    // The whole book was sent back: the lead hands out one more chapter and ends its turn, without reopening the
    // book itself. It must be woken again once that chapter is accepted.
    await call('factory_assign', { taskId: 'chapter9', assignee: 'b1', parentTask: taskId, problem: 'Write a closing chapter, chapter 9',
      acceptance: 'A short chapter with a title', verificationPolicy: policy });
  } else if (actor === 'lead' && action === 'claim') {
    // The lead plans for a moment, so the builders' first turns find nothing assigned to them yet.
    await sleep(800);
    await call('factory_workflow', { action: 'claim', taskId });
    for (const n of chapters) await call('factory_assign', { taskId: `chapter${n}`, assignee: `b${n}`, parentTask: taskId,
      problem: `Write chapter ${n} of the book`, acceptance: 'A short chapter with a title', verificationPolicy: policy });
  } else if (action === 'integrate' || actor === 'lead' && action === 'revise') {
    const parts = [];
    for (const child of await childrenOf(taskId)) {
      parts.push((await call('factory_candidate_files', { candidateId: child.candidate.id, path: `${child.taskId}.md` })).text);
    }
    writeFileSync('book.md', parts.join('\n'));
    const redo = action === 'revise';
    await call('factory_submit_workspace', { taskId, submissionId: `${taskId}-v${redo ? 2 : 1}`, paths: ['book.md'], summary: 'The whole book.',
      ...(redo ? { resolvedFindings: ['epilogue'] } : {}) });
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
