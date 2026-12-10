import test from 'node:test';
import { runFourTurnCases } from './support/fake-upstream.mjs';

// Real time on purpose: it proves that no built-in Node timeout below 200 s cuts a long model turn.
// About 3.5 minutes, so it runs only when asked for (its own CI job sets FACTORY_LONG_TURN=1).
const skip = process.env.FACTORY_LONG_TURN === '1' ? false : 'set FACTORY_LONG_TURN=1 to run the real 200-second turn';

test('a real 200-second turn passes the router for chat, Responses and Anthropic, while a direct call is cut at 150 s', { skip, timeout: 260_000 }, async t => {
  const timings = await runFourTurnCases({ turnMs: 200_000, cutMs: 150_000, tickMs: 20_000 });
  t.diagnostic(`timings ms: ${JSON.stringify(timings)}`);
});
