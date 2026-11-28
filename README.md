<picture>
  <source media="(prefers-reduced-motion: reduce) and (prefers-color-scheme: dark)" srcset="assets/banner-dark-still.webp">
  <source media="(prefers-reduced-motion: reduce)" srcset="assets/banner-light-still.webp">
  <source media="(prefers-color-scheme: dark)" srcset="assets/banner-dark.webp">
  <img src="assets/banner-light.webp" alt="FACTORY, the swarm engine for your app. Your subscription, your own GPUs or any server flow into FACTORY and power your team of agents." width="100%">
</picture>

<h3 align="center">Run a whole team of AI agents from a few lines of code.</h3>

<p align="center">
  FACTORY is a reusable swarm engine you drop into your own app.<br>
  Bring the AI subscription you already pay for, or host open models on your own GPUs.
</p>

<p align="center">
  <a href="https://github.com/flujo-app/FACTORY/releases/latest"><img src="https://img.shields.io/github/v/release/flujo-app/FACTORY?style=flat-square&label=release&color=6d5ef0" alt="Latest release"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-22b8cf?style=flat-square" alt="MIT license"></a>
  <img src="https://img.shields.io/badge/node-22.17%2B%20%7C%2024%2B-5fbf8f?style=flat-square" alt="Node 22.17 or newer, or 24 or newer">
</p>

<p align="center">
  <a href="#try-it-in-a-minute"><b>Try it</b></a> &nbsp;·&nbsp;
  <a href="#bring-your-own-ai"><b>Bring your own AI</b></a> &nbsp;·&nbsp;
  <a href="#go-big"><b>Go big</b></a> &nbsp;·&nbsp;
  <a href="PUBLIC_SDK.md"><b>Full guide</b></a>
</p>

<br>

## Try it in a minute

```sh
npm install https://github.com/flujo-app/FACTORY/releases/download/v0.12.0/flujo-factory-0.12.0.tgz
```

```js
import { Factory } from 'flujo-factory';

const factory = new Factory('team.sqlite');

factory.createSwarm({
  mission: 'Build a landing page',
  agents: [
    { id: 'builder', role: 'developer' },
    { id: 'reviewer', role: 'verifier' },
  ],
});

factory.startLiteWorker({ provider: 'claude', agentId: 'builder', prompt: 'Work on the Factory board' });
```

That's a team. Claude Code opens in your terminal on your normal login, sees the shared job board and gets to work. Change `'claude'` to `'codex'` to use Codex instead.

> [!WARNING]
> Workers can read, change and run anything on the computer they're on, with no permission prompts. Start them in a folder or machine you're happy to hand over.

<br>

## Bring your own AI

Your agents, your choice of brain. Switching is one setting.

| | 💳 Your subscription | 🖥️ Your own GPUs | 🔌 Any server |
|---|---|---|---|
| **Runs on** | Claude Code or Codex | Qwen or Nemotron on your Modal account, Nemotron on RunPod GPUs | Anything that speaks the OpenAI or Anthropic API |
| **You pay** | The plan you already have | From about $4.84 an hour while running, nothing when idle | Whatever that server costs |
| **Your code goes to** | That AI company | Nowhere. It stays in your account | That server |
| **Setup** | Sign in once | One function call | One setting |

<details open>
<summary><b>🖥️ Host your own model</b></summary>
<br>

Needs Python with `pip install modal`, and a signed-in Modal account. FACTORY sets up the GPU server, checks it works, and gives your agents the address and key.

```js
import { ModalSelfHostedModel } from 'flujo-factory';

const model = new ModalSelfHostedModel({ directory: '/private/model' });
await model.deploy({ profile: 'qwen' });

factory.startLiteWorker({
  provider: 'claude',
  agentId: 'builder',
  modelProvider: model.endpoint(),
  providerKey: await model.key(),
});
```

When you're done, `await model.retire()` deletes it all. [More on self-hosting →](selfhost/README.md)

**On RunPod instead,** for example on RunPod credits: `new RunPodSelfHostedModel({ directory })` with your key in `RUNPOD_API_KEY`, then the same calls. It starts Nemotron on a B300 (or a B200 or H200 when none is free), and the pod switches itself off after 8 idle minutes. A stopped pod only costs its weights disk, about $22 a month, until you retire it. [How to start and stop it →](selfhost/runpod/README.md)

</details>

<details>
<summary><b>🔌 Use any server</b></summary>
<br>

```js
factory.startLiteWorker({
  provider: 'claude',
  agentId: 'builder',
  modelProvider: {
    id: 'my-server',
    envKey: 'MY_MODEL_KEY',
    baseUrls: ['https://models.example.com/v1'],
    apis: ['anthropic'],
    model: 'my-model',
  },
  providerKey: process.env.MY_MODEL_KEY,
});
```

</details>

<br>

## Go big

The same idea, on as many cloud machines as you want. Needs a [Fly.io](https://fly.io) account and [flujo-cloud](https://github.com/flujo-app/flujo-cloud).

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

<details>
<summary><b>🐳 Or on your own computer, with Docker</b></summary>

<br>

The same fleet in local containers: no cloud account, no extra setup beyond Docker. `prebuild: true` sets the workers up once, so every container starts in seconds. A model server on your own computer (Ollama, LM Studio) works too. [How it works.](PUBLIC_SDK.md#lite-fleets-on-local-docker)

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
<summary><b>🧚 Or on Fly.io Sprites, with no image to build</b></summary>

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

<table>
  <tr>
    <td align="center" width="33%"><h1>100</h1>agents on 10 cloud machines<br><sub><a href="evidence/cloud-lite-run-20261014.json">in one real run</a></sub></td>
    <td align="center" width="33%"><h1>190</h1>agents sharing one GPU<br><sub><a href="selfhost/README.md#measured-long-agent-conversations-300-token-answers-histories-11k100k-tokens">in one real coding run</a></sub></td>
    <td align="center" width="33%"><h1>~$20</h1>of GPU time for that run<br><sub>2 hours 18 minutes</sub></td>
  </tr>
</table>

<br>

## What you get

<table>
  <tr>
    <td width="50%" valign="top"><b>🗂️ A shared job board</b><br>Agents claim work, so two never pick up the same job.</td>
    <td width="50%" valign="top"><b>✅ Independent review</b><br>One agent builds, another checks. <a href="WORKFLOWS.md">Work only counts once it passes.</a></td>
  </tr>
  <tr>
    <td valign="top"><b>♻️ Survives crashes</b><br>Restart any time. A job that was already sent is never sent twice.</td>
    <td valign="top"><b>💰 Budgets</b><br>Give each agent a share. It can't hand out more than it has.</td>
  </tr>
  <tr>
    <td valign="top"><b>🤖 Your choice of worker</b><br>Claude Code, Codex or <a href="https://github.com/mario-andreschak/FLUJO">FLUJO</a>, on your PC or in the cloud.</td>
    <td valign="top"><b>🧩 Use it your way</b><br>From your code, from the command line, or as an MCP tool for other agents.</td>
  </tr>
</table>

<br>

## Good to know

- **Budgets are bookkeeping.** They limit what FACTORY hands out. They don't stop your provider from charging you, so set limits there too.
- **Check your AI plan's terms** before running lots of agents on one subscription.
- **Not on npm yet.** Install from [GitHub Releases](https://github.com/flujo-app/FACTORY/releases), as shown above.
- **In the cloud you can lock agents down** with `sandbox: 'workspace-write'`. [See the guide.](PUBLIC_SDK.md#claude-code-as-the-worker-program)
- **Give every agent more tools** with `mcpServers` in a fleet plan: MCP servers in each container or on the network, with their keys kept out of logs. [See the guide.](PUBLIC_SDK.md#extra-mcp-servers-for-every-agent)
- **Your own instructions replace the built-in ones,** including how to use the shared job board. [See the guide.](PUBLIC_SDK.md#agent-instructions-and-the-job-board)

<br>

## Learn more

[Full SDK guide](PUBLIC_SDK.md) &nbsp;·&nbsp; [Self-hosted models](selfhost/README.md) &nbsp;·&nbsp; [Reviewed workflows](WORKFLOWS.md) &nbsp;·&nbsp; [Early pilot notes](https://github.com/flujo-app/FACTORY/blob/main/PILOT_NOTES.md)

<sub>Part of the <a href="https://github.com/flujo-app">FLUJO</a> family. MIT licensed, including commercial use.</sub>
