/** Bootstrap on the pinned upstream Node image when a custom registry is unavailable. */
// 2.1.311 ran Claude Fable 5.2 but reported it as an unrecognized model; 2.1.323 (stable on 2026-11-23) knows it.
const CLAUDE_CODE_VERSION = '2.1.323';
const CLAUDE_CODE_LINUX_X64_SHA256 = '604d29a6869409106b6a1110bdadcc8b72e8654a5a865d23258f938a696e348e';
const FLUJO_VERSION = '3.49.9';
const FLUJO_SHA256 = '2b3fe0fd434611454dfe32ae11914dae284f9fca47e8eae36e56b7a5526f3283';
const programInstall = {
  codex: {
    folder: '/data/codex', packages: '', home: 'CODEX_HOME=/data/codex',
    install: `curl -fsSL https://github.com/openai/codex/releases/download/rust-v0.162.1/codex-x86_64-unknown-linux-musl.tar.gz -o /tmp/codex.tar.gz
echo '86f268d81b898f3e144c5ecff2ad2fda2c5802e042d6195b72538fe0fa125057  /tmp/codex.tar.gz' | sha256sum -c -
tar -xzf /tmp/codex.tar.gz -C /usr/local/bin
mv /usr/local/bin/codex-x86_64-unknown-linux-musl /usr/local/bin/codex
curl -fsSL https://github.com/openai/codex/releases/download/rust-v0.162.1/codex-code-mode-host-x86_64-unknown-linux-musl.tar.gz -o /tmp/code-mode.tar.gz
echo '458239ea45c1fc508d89695f180ab352f2834709a8a46929a4466f4f04399ada  /tmp/code-mode.tar.gz' | sha256sum -c -
tar -xzf /tmp/code-mode.tar.gz -C /usr/local/bin
mv /usr/local/bin/codex-code-mode-host-x86_64-unknown-linux-musl /usr/local/bin/codex-code-mode-host`,
  },
  // socat carries Claude Code's sandbox network proxy.
  claude: {
    folder: '/data/claude', packages: ' socat', home: 'CLAUDE_CONFIG_DIR=/data/claude',
    install: `curl -fsSL https://downloads.claude.ai/claude-code-releases/${CLAUDE_CODE_VERSION}/linux-x64/claude -o /tmp/claude
echo '${CLAUDE_CODE_LINUX_X64_SHA256}  /tmp/claude' | sha256sum -c -
install -m 755 /tmp/claude /usr/local/bin/claude
rm -f /tmp/claude`,
  },
  // Kept on the volume, so a restarted Machine does not install it again. An image that already has
  // `flujo` on its path skips this. Install scripts stay off: they only download a browser workers leave off.
  flujo: {
    folder: '/data/flujo /data/factory-private /data/results', packages: ' ripgrep python3-venv python3-pip', home: 'FLUJO_DATA_DIR=/data/flujo',
    install: `if ! command -v flujo >/dev/null 2>&1; then
if [ ! -f /data/flujo-program/.installed-${FLUJO_VERSION} ]; then
rm -rf /data/flujo-program
curl -fsSL https://registry.npmjs.org/flujo-ai/-/flujo-ai-${FLUJO_VERSION}.tgz -o /tmp/flujo.tgz
echo '${FLUJO_SHA256}  /tmp/flujo.tgz' | sha256sum -c -
npm install --prefix /data/flujo-program /tmp/flujo.tgz --ignore-scripts --omit=dev --no-audit --no-fund
rm -f /tmp/flujo.tgz
touch /data/flujo-program/.installed-${FLUJO_VERSION}
fi
ln -sf /data/flujo-program/node_modules/.bin/flujo /usr/local/bin/flujo
fi`,
  },
};

// Where a finished set-up records which SDK bundle and worker program it holds.
const SETUP_RECORD = '/opt/factory/.factory-setup';
function selected(bundleSha256, workerProgram) {
  if (!/^[a-f0-9]{64}$/.test(bundleSha256)) throw new TypeError('Bind the exact SDK bundle SHA256.');
  const program = programInstall[workerProgram];
  if (!program) throw new TypeError('Unknown worker program.');
  return { program, setup: `${bundleSha256} ${workerProgram}` };
}
/** Everything that takes minutes: system packages, the worker program, the SDK and its packages. */
const setupSteps = program => `apt-get update
apt-get install -y --no-install-recommends git gh openssh-client ca-certificates curl procps python3 make g++ xz-utils bubblewrap${program.packages}
${program.install}
tar -xzf /tmp/factory-sdk.tgz --strip-components=1 -C /opt/factory
cd /opt/factory
npm install --omit=dev --ignore-scripts --no-audit --no-fund
npm install --prefix /opt/flujo-bash --no-audit --no-fund @mario.andreschak/mcp-bash@3.46.2`;

/**
 * The start script of a machine. The set-up runs only where it has not been done for this exact bundle
 * and program: a Fly Machine starts from its image every time and always runs it, while a Docker
 * container that is started again, or one made from a pre-built image, goes straight to the runtime.
 */
export function cloudLiteBootstrap(bundleSha256, { workerProgram = 'codex' } = {}) {
  const { program, setup } = selected(bundleSha256, workerProgram);
  return `#!/bin/bash
set -euo pipefail
mkdir -p /data/factory ${program.folder} /opt/factory
exec > >(tee -a /data/factory/bootstrap.log) 2>&1
echo '${bundleSha256}  /tmp/factory-sdk.tgz' | sha256sum -c -
if [ "$(cat ${SETUP_RECORD} 2>/dev/null || true)" != '${setup}' ]; then
${setupSteps(program)}
echo '${setup}' > ${SETUP_RECORD}
fi
cd /opt/factory
export HOME=/data ${program.home}
node --input-type=module - <<'FACTORY_PIN_SOURCE'
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
const config = JSON.parse(Buffer.from(process.env.FACTORY_CLOUD_BOOTSTRAP_B64, 'base64').toString());
// Deploy-key fleets clone and pin inside the runtime over SSH. A finished prepare hook may have changed or removed the
// repository on purpose; a restarted machine then reuses the prepared workspaces, as the runtime does.
const prepared = config.plan.prepare && existsSync('/data/factory/prepare-result.json');
if (config.plan.repositoryRevision && !config.deployKey && !prepared) {
  if (!/^[a-f0-9]{40}$/.test(config.plan.repositoryRevision)) throw new Error('Invalid source revision.');
  const cwd = '/data/repository', env = { ...process.env, GH_TOKEN: config.githubToken, GIT_TERMINAL_PROMPT: '0' };
  const run = (command,args,options={}) => execFileSync(command,args,{env,stdio:['ignore','pipe','pipe'],...options});
  run('gh',['auth','setup-git']);
  if (!existsSync(cwd + '/.git')) {
    run('git',['clone','https://github.com/' + config.plan.repository + '.git',cwd]);
    run('git',['fetch','origin',config.plan.repositoryRevision],{cwd});
    run('git',['checkout','--detach',config.plan.repositoryRevision],{cwd});
  }
  if (run('git',['rev-parse','HEAD'],{cwd}).toString().trim() !== config.plan.repositoryRevision) throw new Error('Retained repository differs from the frozen comparison source.');
}
FACTORY_PIN_SOURCE
exec node bin/factory-cloud-runtime.mjs
`;
}

/**
 * The same set-up as a script for an image build, so it runs once instead of in every container.
 * FLUJO goes into the image rather than onto a machine's volume; the start script then finds it on the path.
 */
export function cloudLiteImageSetup(bundleSha256, { workerProgram = 'codex' } = {}) {
  const { program, setup } = selected(bundleSha256, workerProgram);
  return `#!/bin/bash
set -euo pipefail
mkdir -p /opt/factory
echo '${bundleSha256}  /tmp/factory-sdk.tgz' | sha256sum -c -
${setupSteps(program).replaceAll('/data/flujo-program', '/opt/flujo-program')}
echo '${setup}' > ${SETUP_RECORD}
`;
}
