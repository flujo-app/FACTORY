// Appends <count> abort seals, one per trial <prefix>-<n>, to the seal log at <logPath>.
import { appendSeal } from '../../src/workflows/seal.mjs';

const [logPath, prefix, count] = process.argv.slice(2);
for (let index = 0; index < Number(count); index++) {
  appendSeal({ logPath, kind: 'abort', runId: `${prefix}-${index}`, taskId: 'task-1', body: { pickSeq: null, code: 'TEST_ABORT', message: 'Concurrent append.' } });
}
