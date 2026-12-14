#!/usr/bin/env node
import { readFileSync } from 'node:fs';

const [command, database, ...rest] = process.argv.slice(2);
const usage = 'Usage: factory <create|agent|task|claim|status|pause|resume|template-list|template-read|template-create|template-update|template-delete|template-build|workflow> <database-path> [JSON | @file | -]\nWorkflow input: {"tool":"factory_workflow", "arguments":{"action":"list"}}; also factory_artifact, factory_knowledge, factory_workflow_templates, factory_workflow_events, factory_verification.\nBest-of-k attempts (experimental): factory swarm <info|strip|fingerprint|leak-check|select|seal|seal-verify|next|stuck|judge-prompt|judge-request|judge-score|judge-combine> [JSON | @file | -]\nModel router (experimental): factory router --config <file | @file | ->\nDisposable job machines (experimental): factory fly-jobs <ensure-app|list|sweep|stop-all|meter> --app <name> --app-pattern <regex> [options]\nFleet operator: factory operator <run|status|rollout|resize|clear|pause-intake|resume-intake> ... (factory operator --help)\n';
if (command === 'router') {
  // Loads only the router modules; runs until SIGINT or SIGTERM.
  const { runRouterCli } = await import('../src/router-cli.mjs');
  process.exitCode = await runRouterCli(process.argv.slice(3));
} else if (command === 'fly-jobs') {
  // Loads only the job machine modules; every command names its app and a pattern the app must match.
  const { runFlyJobsCli } = await import('../src/fly-jobs-cli.mjs');
  process.exitCode = await runFlyJobsCli(process.argv.slice(3));
} else if (command === 'operator') {
  // Loads only the fleet operator: runs a cloud-lite fleet, or files a request for the operator that runs it.
  const { runOperatorCli } = await import('../src/fleet-operator/cli.mjs');
  process.exitCode = await runOperatorCli(process.argv.slice(3));
} else if (command === 'swarm') {
  // Loads only the swarm modules, not the database or workflow code.
  const { runSwarmCli } = await import('../src/swarm-cli.mjs');
  process.exitCode = await runSwarmCli(process.argv.slice(3));
} else if (!command || command === '--help' || command === 'help') {
  process.stdout.write(usage);
} else {
  try {
    if (!database || !['create','agent','task','claim','status','pause','resume','template-list','template-read','template-create','template-update','template-delete','template-build','workflow'].includes(command)) throw new Error(usage.trim());
    const mutating = ['create','agent','task','claim','template-read','template-create','template-update','template-delete','template-build','workflow'].includes(command);
    if (mutating !== (rest.length === 1)) throw new Error(mutating ? 'Exactly one JSON argument is required.' : 'Unexpected arguments.');
    const source = mutating ? rest[0] === '-' ? readFileSync(0, 'utf8')
      : rest[0].startsWith('@') ? readFileSync(rest[0].slice(1), 'utf8') : rest[0] : undefined;
    if (source && source.length > 1024 * 1024) throw new Error('Input exceeds 1 MiB.');
    const input = mutating ? JSON.parse(source) : undefined;
    const [{ Factory }, { callLocalWorkflowTool }] = await Promise.all([import('../src/public-sdk.mjs'), import('../src/workflows/local.mjs')]);
    const factory = new Factory(database);
    const result = await ({ create: () => factory.createSwarm(input), agent: () => factory.addAgent(input),
      workflow: () => callLocalWorkflowTool(database, input.tool, input.arguments, {actor:input.actor??'root',allowedScopes:input.allowedScopes??['development']}),
      task: () => factory.addTask(input), claim: () => factory.claimTask(input),
      'template-list': () => factory.listTemplates(),
      'template-read': () => factory.getTemplate(input.name),
      'template-create': () => factory.createTemplate(input),
      'template-update': () => { const {name,...options}=input; return factory.updateTemplate(name,options); },
      'template-delete': () => { const {name,...options}=input; return factory.deleteTemplate(name,options); },
      'template-build': () => { const {name='generic',...options}=input; return factory.buildTemplate(name,options); },
      status: () => factory.status(), pause: () => factory.pause(), resume: () => factory.resume() })[command]();
    process.stdout.write(JSON.stringify(result) + '\n');
  } catch (error) {
    process.stderr.write(JSON.stringify({ code: error.code ?? 'FACTORY_ERROR', message: error.message }) + '\n');
    process.exitCode = 1;
  }
}
