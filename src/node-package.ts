import { copyFile, mkdir, readFile } from 'node:fs/promises';
import { join, posix, resolve } from 'node:path';
import { checked, json, run, write } from './system.ts';
import type { NodeProfile } from './repository.ts';

export async function makeEnvironment(directory: string, checkout: string, sha: string, profile: NodeProfile) {
  await mkdir(directory, { recursive: true });
  await checked('tar', ['-cf', join(directory, 'base.tar'), '-C', checkout, '.'], checkout);
  const pkg = JSON.parse(await readFile(join(checkout, 'package.json'), 'utf8'));
  const lock = JSON.parse(await readFile(join(checkout, 'package-lock.json'), 'utf8'));
  const { name, version, engines, packageManager, dependencies, devDependencies, optionalDependencies, peerDependencies, peerDependenciesMeta } = pkg;
  await json(join(directory, 'package.json'), {
    name, version, engines, packageManager, dependencies, devDependencies, optionalDependencies, peerDependencies, peerDependenciesMeta,
  });
  // npm lockfile v2 duplicates the package graph. Use the inspected packages map only.
  await json(join(directory, 'package-lock.json'), { name: lock.name, version: lock.version,
    lockfileVersion: 3, requires: true, packages: lock.packages });
  await write(join(directory, 'Dockerfile'), `FROM ${profile.image} AS dependencies
WORKDIR /locked
COPY package.json package-lock.json ./
RUN node -e 'const p=require("./package.json");const v=require("/usr/local/lib/node_modules/npm/node_modules/semver");const range=p.engines?.node;if(range&&!v.satisfies(process.version,range))throw Error("Repository requires Node "+range+", adapter offers "+process.version);const npm="npm@"+require("/usr/local/lib/node_modules/npm/package.json").version;if(p.packageManager&&p.packageManager!==npm)throw Error("Repository requires "+p.packageManager+", adapter offers "+npm)'
RUN ${profile.install}

FROM ${profile.image}
ENV CI=true HUSKY=0 TZ=UTC
WORKDIR /app
ADD base.tar /app/
COPY --from=dependencies --chown=node:node /locked/node_modules /app/node_modules
RUN git config --system --add safe.directory /app && test "$(git rev-parse HEAD)" = "${sha}" \\
    && chown -R node:node /app && chown -R root:root /app/.git \\
    && install -d -m 0755 /logs/verifier /opt/factory-submission
`);
}

export const collectSource = (profile: NodeProfile) => profile.sourceRoots.map(root =>
  `test -d /app/${root} && test ! -L /app/${root} ` +
  `&& test -z "$(find /app/${root} ! -type f ! -type d -print -quit)" ` +
  `&& test "$(du -sb /app/${root} | cut -f1)" -le 67108864 ` +
  `&& test "$(find /app/${root} -print | wc -l)" -le 12000 ` +
  `&& mkdir -p /opt/factory-submission/source/${root} ` +
  `&& cp -R --no-preserve=ownership,mode -- /app/${root}/. /opt/factory-submission/source/${root}/ ` +
  `&& chown -R node:node /opt/factory-submission/source/${root}`).join(' && ');

interface NodeTask {
  id: string; directory: string; environment: string; profile: NodeProfile; url: string; sha: string;
  instruction: string; feature: string; placement: string; ids: string[]; regressions: string[];
  patch: string; mutationPatch?: string; checkout: string; upstream: string | null;
}

export async function packageNodeTask(task: NodeTask) {
  const { directory, profile, placement, regressions } = task;
  const save = (path: string, contents: string) => write(join(directory, path), contents);
  await mkdir(join(directory, 'environment'), { recursive: true });
  await Promise.all(['Dockerfile', 'base.tar', 'package.json', 'package-lock.json'].map(file =>
    copyFile(join(task.environment, file), join(directory, 'environment', file))));
  await save('instruction.md', task.instruction);
  await save('task.toml', `schema_version = "1.4"
source = "${task.url}"
artifacts = [{ source = "/opt/factory-submission/source", destination = "production-source" }]

[task]
name = "innodata/${task.id}"
version = "1.0.0"

[metadata]
repository = "${task.url}"
base_commit = "${task.sha}"
license = "${profile.license}"
language = "${profile.language}"
framework = "${profile.runner}"
package_manager = "${profile.manager}"
upstream_validation = "${task.upstream ? 'source-reviewed' : 'incomplete'}"
${task.upstream ? `upstream_commit = "${task.upstream}"\n` : ''}
[environment]
network_mode = "no-network"
build_timeout_sec = 600
cpus = 2
memory_mb = 3072
storage_mb = 6144

[agent]
user = "node"
timeout_sec = 900

[verifier]
timeout_sec = 180
environment_mode = "separate"
network_mode = "no-network"
user = "root"

[[verifier.collect]]
command = ${JSON.stringify(collectSource(profile))}
user = "root"
`);
  await save('solution/feature.patch', task.patch);
  if (task.mutationPatch) await save('solution/mutation.patch', task.mutationPatch);
  await save('solution/solve.sh', '#!/bin/bash\nset -euo pipefail\ncd /app\ngit apply /solution/feature.patch\n' +
    (task.mutationPatch ? 'git apply /solution/mutation.patch\n' : ''));
  const filename = posix.basename(placement);
  await save('tests/' + filename, task.feature);
  await save('tests/score.mjs', await readFile(new URL('../templates/score.mjs', import.meta.url), 'utf8'));
  await json(join(directory, 'tests/fail_to_pass.json'), { file: placement, tests: task.ids });
  await json(join(directory, 'tests/pass_to_pass.json'), { files: regressions });
  for (const [index, file] of regressions.entries()) {
    await save('tests/regressions/' + index, await readFile(join(task.checkout, file), 'utf8'));
  }
  if (profile.runner === 'mocha') {
    await save('tests/mocha-report.cjs', await readFile(new URL('../templates/mocha-report.cjs', import.meta.url), 'utf8'));
  } else {
    await save('tests/runtime.config.mjs', 'export default ' + JSON.stringify({
      root: '/app', test: { include: [placement, ...regressions], globals: true, retry: 0, maxWorkers: 2, minWorkers: 1 },
    }) + '\n');
  }
  const runTests = profile.runner === 'mocha'
    ? 'runuser -u node -- env FACTORY_REPORT="$report" node node_modules/mocha/bin/mocha.js --no-config --no-package --timeout 5000 --reporter /tests/mocha-report.cjs ' +
      [placement, ...regressions].map(file => "'" + file + "'").join(' ')
    : 'runuser -u node -- node node_modules/vitest/vitest.mjs run --config /tests/runtime.config.mjs --reporter=default --reporter=json --outputFile.json="$report"';
  await save('tests/test.sh', `#!/bin/bash
set -euo pipefail
cd /app
mkdir -p /logs/verifier
chmod 0755 /logs/verifier
scratch=$(mktemp -d)
trap 'rm -rf -- "$scratch"' EXIT
chown node:node "$scratch"
${profile.sourceRoots.map(root => `test -d '/opt/factory-submission/source/${root}'
mv -T -- '${root}' "$scratch/original-${root}"
mv -T -- '/opt/factory-submission/source/${root}' '${root}'`).join('\n')}
${profile.build ? `runuser -u node -- timeout 100 ${profile.build} > /logs/verifier/build.log 2>&1` : ''}
${profile.compile ? `runuser -u node -- timeout 100 ${profile.compile} > /logs/verifier/typescript.log 2>&1` : ''}
restore() {
  local parent
  parent=$(dirname "$1")
  [[ "$(realpath -m "$parent")" == "/app/$parent" ]]
  rm -f -- "$1"
  install -m 0644 "$2" "$1"
}
restore '${placement}' '/tests/${filename}'
${regressions.map((file, index) => `restore '${file}' /tests/regressions/${index}`).join('\n')}
${profile.runner === 'vitest' ? 'rm -f -- /app/vitest.{workspace,projects}.{ts,mts,cts,js,mjs,cjs,json}' : ''}
report="$scratch/report.json"
status=0
${runTests} > /logs/verifier/${profile.runner}.log 2>&1 || status=$?
node /tests/score.mjs "$report" "$status"
`);
}

export async function dockerCommand(args: string[], cwd: string, timeout = 120_000, evidence?: string) {
  const result = await run('docker', args, cwd, timeout, {}, { maxOutput: 256 * 1024 });
  if (evidence) await json(evidence, { command: 'docker', args, ...result });
  if (result.code !== 0) {
    const output = [result.stderr, result.stdout].filter(Boolean).join('\n');
    const detail = output.split(/\r?\n/).find(line =>
      /read-only file system|no space left on device|input\/output error/i.test(line)) ??
      output.split(/\r?\n/).find(line => /^(?:ERROR:|Error response from daemon)/i.test(line)) ??
      output.slice(-1400).trim();
    throw new Error('docker ' + args[0] + ' failed (exit ' + result.code + ')' + (detail ? ': ' + detail.trim() : ''));
  }
  return result;
}

export async function offlineRun(directory: string, image: string, name: string, phase: 'baseline' | 'nop' | 'oracle' | 'mutation',
  profile: NodeProfile, taskDirectory?: string) {
  await mkdir(directory, { recursive: true });
  const inContainer = phase === 'baseline'
    ? [profile.build, profile.compile, profile.baseline].filter(Boolean).map(command => 'timeout 100 ' + command).join(' && ')
    : [phase === 'nop' ? '' : 'bash /solution/solve.sh', collectSource(profile), 'bash /tests/test.sh'].filter(Boolean).join(' && ');
  const args = ['create', '--name', name, '--network', 'none', '--cpus', '2', '--memory', '3g',
    '--pids-limit', '256', '--ulimit', 'fsize=268435456:268435456', '--security-opt', 'no-new-privileges:true',
    '--user', phase === 'baseline' ? 'node' : 'root'];
  // The legacy-compatible verifier shell changes identity to node before running any repository code.
  args.push('--cap-drop', 'ALL', ...(phase === 'baseline' ? [] : ['--cap-add', 'SETUID', '--cap-add', 'SETGID',
    '--cap-add', 'CHOWN', '--cap-add', 'DAC_OVERRIDE', '--cap-add', 'FOWNER']), image, 'bash', '-c', 'set -euo pipefail; ' + inContainer);
  await dockerCommand(args, directory);
  try {
    if (taskDirectory) {
      for (const part of ['tests', 'solution']) await dockerCommand(['cp', resolve(taskDirectory, part), name + ':/' + part], directory);
    }
    const result = await run('docker', ['start', '--attach', name], directory, 385_000, {}, { maxOutput: 256 * 1024 });
    await json(join(directory, 'command.json'), { phase, ...result });
    if (result.code !== 0) throw new Error('Isolated ' + phase + ' command failed: ' +
      (result.stderr || result.stdout).slice(-2500).trim());
    if (phase !== 'baseline') {
      await dockerCommand(['cp', name + ':/logs/verifier', directory], directory);
      return JSON.parse(await readFile(join(directory, 'verifier/outcomes.json'), 'utf8'));
    }
  } finally {
    await run('docker', ['rm', '-f', name], directory, 25_000).catch(() => undefined);
  }
}
