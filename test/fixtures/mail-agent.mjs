// Stands in for `claude -p` in test/team-board.test.mjs. Each run is one turn of one agent: it reads its new mail
// through the same board tools a real worker has, answers every "ping" and does nothing else. No model is called.
import { appendFileSync } from 'node:fs';
import { localBoard } from '../../src/local-board.mjs';

const [database, , actor] = JSON.parse(process.argv.at(-1)).mcpServers.factory.args.slice(-3);
const board = localBoard(database, { actor, cwd: process.cwd() });
const say = text => process.stdout.write(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text }] } }) + '\n');
const { messages } = await board.call('factory_inbox', {});
say(`I have ${messages.length} new message(s).`);
for (const message of messages) {
  appendFileSync('mail-seen.jsonl', JSON.stringify(message) + '\n');
  if (/ping/i.test(message.text)) await board.call('factory_message', { replyTo: message.messageId, text: `pong from ${actor}`, kind: 'answer' });
}
