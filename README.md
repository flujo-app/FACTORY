<picture>
  <source media="(prefers-reduced-motion: reduce) and (prefers-color-scheme: dark)" srcset="assets/banner-dark-still.webp">
  <source media="(prefers-reduced-motion: reduce)" srcset="assets/banner-light-still.webp">
  <source media="(prefers-color-scheme: dark)" srcset="assets/banner-dark.webp">
  <img src="assets/banner-light.webp" alt="FACTORY, the swarm engine for your app. Your subscription, your own GPUs or any server flow into FACTORY and power your team of agents." width="100%">
</picture>

<h3 align="center">Your AI agent runs a whole team of AI agents.</h3>

<p align="center">
  Connect FACTORY to Claude Code or Codex, then say what you want done.<br>
  Your agent puts the team together, hands out the work and keeps watch.<br>
  Work only counts once a second agent has checked it.
</p>

<p align="center">
  <a href="https://github.com/flujo-app/FACTORY/releases/latest"><img src="https://img.shields.io/github/v/release/flujo-app/FACTORY?style=flat-square&label=release&color=6d5ef0" alt="Latest release"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-22b8cf?style=flat-square" alt="MIT license"></a>
  <img src="https://img.shields.io/badge/node-22.17%2B%20%7C%2024%2B-5fbf8f?style=flat-square" alt="Node 22.17 or newer, or 24 or newer">
</p>

<p align="center">
  <a href="#try-it-in-a-minute"><b>Try it</b></a> &nbsp;·&nbsp;
  <a href="#how-it-works"><b>How it works</b></a> &nbsp;·&nbsp;
  <a href="#bring-your-own-ai"><b>Bring your own AI</b></a> &nbsp;·&nbsp;
  <a href="#go-big"><b>Go big</b></a> &nbsp;·&nbsp;
  <a href="PUBLIC_SDK.md#let-your-agent-run-the-team"><b>Full guide</b></a>
</p>

<br>

## Try it in a minute

**1. Install FACTORY and connect it to your agent.**

```sh
npm install -g flujo-factory
claude mcp add factory -- factory-mcp team.sqlite
```

Using Codex? `codex mcp add factory -- factory-mcp team.sqlite`. Each release is also on [GitHub Releases](https://github.com/flujo-app/FACTORY/releases), with checksums.

Workers sign in the way `claude` and `codex` do in your terminal. If Claude Code workers can't sign in, run `claude setup-token` and add `-e CLAUDE_CODE_OAUTH_TOKEN=<the token>` to the `claude mcp add` line. [More on signing in.](PUBLIC_SDK.md#let-your-agent-run-the-team)

**2. Ask your agent.**

> Use FACTORY to build a landing page for my bakery. One builder makes it, one reviewer checks it.

That's all. Your agent uses the tools FACTORY gives it to:

1. **set up the team**: a builder and a reviewer;
2. **write the task**: what to make, and what counts as done;
3. **start each team member** as its own Claude Code or Codex on your computer, each locked to its own name;
4. **keep watch**: the builder hands the page in, the reviewer checks it, and the task only counts as done when the reviewer accepts it.

Ask for "Codex" and the workers run on Codex instead. Ask your agent how it's going at any time.

> [!WARNING]
> Workers can read, change and run anything on the computer they're on, with no permission prompts. Start them in a folder or machine you're happy to hand over.

<br>

## How it works

<table>
  <tr>
    <td width="50%" valign="top"><b>🗂️ One shared job board</b><br>A small file in your folder. Agents take work from it, so two never do the same job. Everything is saved as it happens, so you can stop and pick up again later.</td>
    <td width="50%" valign="top"><b>🪪 One name per worker</b><br>Each worker can only take, hand in and review work as itself. The reviewer can't be the builder, and no worker can act as the boss.</td>
  </tr>
  <tr>
    <td valign="top"><b>✅ Work counts after review</b><br>A task is done only when its reviewer accepts it, and any checks you asked for (commands that must pass) have passed. <a href="WORKFLOWS.md">How review works.</a></td>
    <td valign="top"><b>😴 Waiting is free</b><br>A worker with nothing to do waits without using your AI plan, wakes up when there is new work for it, and stops by itself when its part is done.</td>
  </tr>
</table>

<table>
  <tr>
    <td align="center" width="50%"><h1>1 sentence</h1>was enough for Claude Code to set up a builder and a reviewer, get a file made and checked, and report back<br><sub><a href="evidence/local-team-20261128.json">in a real run</a>, about one minute from start to finish</sub></td>
    <td align="center" width="50%"><h1>100</h1>agent sessions on 10 cloud machines<br><sub><a href="evidence/cloud-lite-run-20261014.json">in one real run</a>; it was a scale test, and no finished change is credited to the team</sub></td>
  </tr>
</table>

<br>

## Bring your own AI

Your agents, your choice of brain. Your agent picks it when it starts a worker.

| | 💳 Your subscription | 🖥️ Your own GPUs | 🔌 Any server |
|---|---|---|---|
| **Runs on** | Claude Code or Codex | Qwen or Nemotron on your Modal account, Nemotron on RunPod GPUs | Anything that speaks the OpenAI or Anthropic API |
| **You pay** | The plan you already have | From about $4.84 an hour while it runs ([Modal list price](selfhost/README.md), GPU only), nothing when idle | Whatever that server costs |
| **Your code goes to** | That AI company | Only your own Modal or RunPod account | That server |
| **Setup** | Sign in once | Two commands | One small file |

<details>
<summary><b>🖥️ Host your own model</b></summary>
<br>

Needs Python with `pip install modal`, and a signed-in Modal account. FACTORY sets up the GPU server, checks it works, and writes down its address. Your agent can run these for you:

```sh
factory-selfhost deploy --dir ./private/model --profile qwen
factory-selfhost endpoint --dir ./private/model --out endpoint.json
```

Then tell your agent to start the workers with `endpoint.json`. The key stays in an environment variable that the file names. `factory-selfhost retire --dir ./private/model` deletes it all. [More on self-hosting →](selfhost/README.md)

**On RunPod instead,** for example on RunPod credits: add `--cloud runpod` and your key in `RUNPOD_API_KEY`. It starts Nemotron on a B300 (or a B200 or H200 when none is free), and the pod switches itself off after 8 idle minutes. A stopped pod only costs its disk, about $22 a month, until you retire it. [How to start and stop it →](selfhost/runpod/README.md)

</details>

<details>
<summary><b>🔌 Use any server</b></summary>
<br>

Describe the server in a small file, put its key in the environment variable the file names, and tell your agent to start the workers with it:

```json
{
  "id": "my-server",
  "envKey": "MY_MODEL_KEY",
  "baseUrls": ["https://models.example.com/v1"],
  "apis": ["anthropic"],
  "model": "my-model"
}
```

</details>

<br>

## Go big

The same idea on many machines at once: whole fleets of teams in the cloud on [Fly.io](https://fly.io), on Fly.io Sprites, or in Docker on your own computer. Today a fleet starts from a short script, which your agent can write and run for you. Fleet tools for your agent, like the ones above, are planned ([#46](https://github.com/flujo-app/FACTORY/issues/46)).

<details>
<summary><b>☁️ On Fly.io</b></summary>

<br>

Needs a [Fly.io](https://fly.io) account and [flujo-cloud](https://github.com/flujo-app/flujo-cloud).

```js
import { FactoryCloudLiteFleet, ClaudeSubscriptionBroker } from 'flujo-factory';

const fleet = new FactoryCloudLiteFleet({
  directory: '/private/fleet',
  flujoCloudPath: '/path/to/flujo-cloud',
  auth: new ClaudeSubscriptionBroker({ tokenFile: '/private/claude-token' }),
});

await fleet.deploy({
  runId: 'launch',
  app: 'my-swarm',
  goal: 'Fix every open bug',
  workerProgram: 'claude',
  machines: 10,
  agentsPerMachine: 10,
}, { image, bundlePath });
```

</details>

<details>
<summary><b>🐳 In Docker on your own computer</b></summary>

<br>

No cloud account, nothing to set up beyond Docker. `prebuild: true` sets the workers up once, so every container starts in seconds. A model server on your own computer (Ollama, LM Studio) works too. [How it works.](PUBLIC_SDK.md#lite-fleets-on-local-docker)

```js
import { FactoryDockerLiteFleet, ClaudeSubscriptionBroker } from 'flujo-factory';

const fleet = new FactoryDockerLiteFleet({
  directory: '/private/fleet',
  auth: new ClaudeSubscriptionBroker({ tokenFile: '/private/claude-token' }),
});

await fleet.deploy({
  runId: 'launch',
  app: 'my-swarm',
  goal: 'Fix every open bug',
  workerProgram: 'claude',
  machines: 3,
  agentsPerMachine: 4,
}, { prebuild: true });
```

</details>

<details>
<summary><b>🧚 On Fly.io Sprites, with no image to build</b></summary>

<br>

A [Sprite](https://sprites.dev) is a ready-made Linux computer with Node, git and Claude Code already on it. One Sprite per machine, the board on the first one, and only a Sprites token from the Fly dashboard. Sprites stay awake while the workers run and pause when the fleet stops. [How it works.](PUBLIC_SDK.md#lite-fleets-on-flyio-sprites)

```js
import { FactorySpriteLiteFleet, ClaudeSubscriptionBroker } from 'flujo-factory';

const fleet = new FactorySpriteLiteFleet({
  directory: '/private/fleet',
  tokenFile: '/private/sprites-token',
  auth: new ClaudeSubscriptionBroker({ tokenFile: '/private/claude-token' }),
});

await fleet.deploy({
  runId: 'launch',
  app: 'my-swarm',
  goal: 'Fix every open bug',
  workerProgram: 'claude',
  machines: 3,
  agentsPerMachine: 10,
});
```

</details>

<br>

## Watch your team in herdr

[herdr](https://herdr.dev) is a terminal app that shows many coding agents side by side. Its sidebar tells you which one is working, which is waiting and which needs you. Start a FACTORY worker in a herdr pane, in the folder with your team's board, and it shows up as that team member, with the job it is on:

```sh
factory-lite claude team.sqlite --agent builder "Work on the board"
factory-lite codex team.sqlite --agent reviewer "Work on the board"
```

- **Its name:** `FACTORY · builder` instead of plain "Claude" or "Codex". The pane title is the job, for example "page: Build a landing page".
- **Its job, kept up to date:** `next: page` while the job waits for it, `building page` once it took it, `fixing page` when a review sends it back, and `reviewing page` for the reviewer.
- **Nothing to set up**, and no change to herdr. herdr still decides on its own who is working, waiting or needs you; FACTORY only adds the name and the job. When the worker stops, its label goes. Outside herdr nothing changes.

For now this covers workers you start yourself in a pane. Workers your agent starts for you run in the background without a pane, so they don't show up in herdr yet. [More in the guide.](PUBLIC_SDK.md#seeing-your-workers-in-herdr)

<br>

## Prefer to write the code yourself?

Everything your agent does is also a few lines of JavaScript:

```js
import { Factory, FactoryWorkflow } from 'flujo-factory';

const factory = new Factory('team.sqlite');
factory.createSwarm({
  mission: 'Build a landing page',
  agents: [{ id: 'builder', role: 'developer' }, { id: 'reviewer', role: 'verifier' }],
});

const board = new FactoryWorkflow(factory.database);
board.createTask({
  taskId: 'page', assignee: 'builder', reviewerId: 'reviewer',
  problem: 'Build a landing page for a bakery in index.html.',
  acceptance: 'One page that reads well on a phone.',
  verificationPolicy: { mode: 'review-only', reason: 'Design is a judgment call.' },
});
board.close();

await factory.workers.start({ agentId: 'builder' });
await factory.workers.start({ agentId: 'reviewer' });
```

There is a command line too (`factory`, `factory-lite`). [Full guide →](PUBLIC_SDK.md)

<br>

## Good to know

- **After a crash, nothing is quietly done twice.** FACTORY writes down every outside action before it starts it. If a crash leaves one unclear, it is flagged for you to check instead of being repeated. It cannot undo what an outside service already did.
- **Budgets are bookkeeping.** You can give each agent a share of a budget, and FACTORY won't hand out more than the total. It doesn't stop your provider from charging you, so set limits there too.
- **Check your AI plan's terms** before running lots of agents on one subscription.
- **In the cloud you can lock agents down** with `sandbox: 'workspace-write'`. [See the guide.](PUBLIC_SDK.md#claude-code-as-the-worker-program)
- **Give every fleet agent more tools** with `mcpServers` in a fleet plan. [See the guide.](PUBLIC_SDK.md#extra-mcp-servers-for-every-agent)

<br>

## Learn more

[Your agent runs the team](PUBLIC_SDK.md#let-your-agent-run-the-team) &nbsp;·&nbsp; [Full SDK guide](PUBLIC_SDK.md) &nbsp;·&nbsp; [Self-hosted models](selfhost/README.md) &nbsp;·&nbsp; [How review works](WORKFLOWS.md)

<sub>Part of the <a href="https://github.com/flujo-app">FLUJO</a> family. MIT licensed, including commercial use.</sub>
