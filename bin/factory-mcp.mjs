#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { localBoard } from '../src/local-board.mjs';
import { callLocalWorkflowTool } from '../src/workflows/local.mjs';
import { herdrReporter, workerJob } from '../src/herdr.mjs';

const database = process.argv[2];
const options = process.argv.slice(3);
let boundActor='root', allowedScopes=['development'];
for (let index=0;index<options.length;index+=2) {
  if(options[index]==='--actor' && /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(options[index+1]??'')) boundActor=options[index+1];
  else if(options[index]==='--verification-scopes' && options[index+1]?.split(',').every(scope=>['development','publication','release','live'].includes(scope))) allowedScopes=options[index+1].split(',');
  else { process.stderr.write('Invalid trusted MCP launch options.\n'); process.exit(1); }
}
if (!database) {
  process.stderr.write('Usage: factory-mcp <database-path> [--actor <cell-id>] [--verification-scopes development,publication,release,live]\n');
  process.exit(1);
}
// The tools, their descriptions and their checks live in src/local-board.mjs, shared with apps that host a team in
// their own process (FactoryTeam), so both offer exactly the same board.
const board = localBoard(database, { actor: boundActor, allowedScopes });
const packageVersion = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
const server = new Server({ name: 'factory-local', version: packageVersion }, { capabilities: { tools: {} }, instructions: board.instructions });
server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: board.tools }));
server.setRequestHandler(CallToolRequestSchema, async request => {
  try {
    const result = await board.call(request.params.name, request.params.arguments ?? {});
    return { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result };
  } catch (error) {
    return { isError: true, content: [{ type: 'text', text: error.code === 'SUPERVISOR_ONLY' || error.code === 'UNKNOWN_TOOL' ? error.message : `${error.code ?? 'FACTORY_ERROR'}: ${error.message}` }] };
  } finally { setImmediate(showJob); }
});
// A worker started by factory-lite inside a herdr pane shows its name and job in herdr's sidebar.
// Only a worker's own board does this (never root's), and only when factory-lite handed it herdr's settings.
const herdr = boundActor === 'root' ? null : herdrReporter({ program: process.env.FACTORY_HERDR_AGENT });
let shown, shownAt = 0, looking = false, again = false;
async function showJob() {
  if (!herdr) return;
  // One look at a time, so an older look can never finish after a newer one and put its job back.
  if (looking) { again = true; return; }
  looking = true;
  try {
    do {
      again = false;
      let job = null;
      try { job = workerJob((await callLocalWorkflowTool(board.database, 'factory_workflow', { action: 'list' }, { actor: 'root', allowedScopes })).tasks, boundActor); } catch {}
      const key = JSON.stringify(job);
      // Unchanged labels are sent again twice a day, before herdr's one-day limit removes them.
      if (key === shown && Date.now() - shownAt < 43_200_000) continue;
      shown = key; shownAt = Date.now();
      void herdr.show({ agentId: boundActor, job });
    } while (again);
  } finally { looking = false; }
}
// Other agents change the board too (a review sends work back): look again now and then.
if (herdr) setInterval(showJob, 15000).unref();
await server.connect(new StdioServerTransport());
void showJob();
