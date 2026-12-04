import { access, copyFile, readFile, readdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { checked, git, json, repository, run, write } from './system.ts';
import { instruction } from './roles.ts';
import type { Assignment, TestPlan } from './roles.ts';

const scoreScript = new URL('../templates/score.mjs', import.meta.url);
const submission = '/opt/factory-submission/source';

export async function packageTask(input: {
  directory: string; pristine: string; base: string; pmVersion: string; sourceRoot: string;
  assignment: Assignment; tests: TestPlan; patch: string; mutationPatch?: string;
  upstream: string | null; archive?: string;
}) {
  const { directory, pristine, base, pmVersion, sourceRoot, assignment, tests, patch, mutationPatch, upstream } = input;
  const save = (path: string, content: string) => write(join(directory, path), content);
  const files = tests.regressions.map(path => `'${path}'`).join(' ');
  await save('instruction.md', instruction(assignment));
  await save('task.toml', `schema_version = "1.4"
source = "${repository}"
artifacts = [{ source = "${submission}", destination = "zod-source" }]

[task]
name = "innodata/${assignment.slug}"
version = "1.0.0"

[metadata]
track = 1
category = "software-engineering"
repository = "${repository}"
base_commit = "${base}"
license = "MIT"
upstream_validation = "${upstream ? 'source-reviewed' : 'incomplete'}"
${upstream ? `upstream_commit = "${upstream}"\n` : ''}
[environment]
build_timeout_sec = 1200
cpus = 2
memory_mb = 4096

[agent]
timeout_sec = 1800
user = "node"

[verifier]
timeout_sec = 600
environment_mode = "separate"
network_mode = "no-network"
user = "root"

[[verifier.collect]]
command = "mkdir -p ${submission} && cp -a -- /app/${sourceRoot}/. ${submission}/"
user = "root"
`);
  await save('environment/Dockerfile', `FROM node:22.17.0-bookworm
ENV CI=true HUSKY=0 TZ=UTC
WORKDIR /app
ADD base.tar /app/
RUN git config --global --add safe.directory /app \\
    && test "$(git rev-parse HEAD)" = "${base}" \\
    && npm install --global pnpm@${pmVersion} \\
    && pnpm install --frozen-lockfile \\
    && pnpm run build \\
    && git reset --hard HEAD \\
    && mkdir -p /opt/factory-submission \\
    && chown -R node:node /app
`);
  const baseArchive = join(directory, 'environment/base.tar');
  if (input.archive) await copyFile(input.archive, baseArchive);
  else await checked('tar', ['-cf', baseArchive, '-C', pristine, '.'], pristine);
  await save('solution/feature.patch', patch);
  if (mutationPatch) await save('solution/mutation.patch', mutationPatch);
  await save('solution/solve.sh', `#!/usr/bin/env bash
set -euo pipefail
cd /app
git apply /solution/feature.patch
${mutationPatch ? 'git apply /solution/mutation.patch\n' : ''}`);
  await save('tests/feature.test.ts', tests.feature);
  await save('tests/score.mjs', await readFile(scoreScript, 'utf8'));
  const consoleSetup = await access(join(pristine, 'scripts/fail-on-console.ts')).then(() => true, () => false);
  await save('tests/runtime.config.mjs', 'export default ' + JSON.stringify({
    root: '/app',
    resolve: { conditions: ['@zod/source'] },
    test: {
      include: [tests.placement, ...tests.regressions],
      setupFiles: consoleSetup ? ['scripts/fail-on-console.ts'] : [],
      typecheck: { enabled: false },
      isolate: true,
      retry: 0,
    },
  }, null, 2) + '\n');
  await json(join(directory, 'tests/fail_to_pass.json'), { file: tests.placement, tests: tests.featureIds });
  await json(join(directory, 'tests/pass_to_pass.json'), { files: tests.regressions });
  for (const [index, path] of tests.regressions.entries()) {
    await save(`tests/regression/${index}.ts`, await git(pristine, 'show', 'HEAD:' + path));
  }
  await save('tests/test.sh', `#!/usr/bin/env bash
set -euo pipefail
cd /app
mkdir -p /logs/verifier
scratch=$(mktemp -d)
trap 'rm -rf -- "$scratch"' EXIT
chown node:node "$scratch"

test -d '${submission}'
mv -T -- '${sourceRoot}' "$scratch/original-source"
mv -T -- '${submission}' '${sourceRoot}'

restore_test() {
    local destination="$1" source="$2" parent
    parent=$(dirname "$destination")
    if [[ "$(realpath -m "$parent")" != "/app/$parent" ]]; then
        echo "Invalid test directory $parent" >&2
        exit 2
    fi
    mkdir -p -- "$parent"
    rm -f -- "$destination"
    install -m 0644 "$source" "$destination"
}

restore_test '${tests.placement}' /tests/feature.test.ts
regressions=(${files})
for index in "\${!regressions[@]}"; do
    restore_test "\${regressions[index]}" "/tests/regression/$index.ts"
done

# Vitest 2 finds workspace configs even when --config is set. The verifier
# uses its own runtime configuration in this separate container.
rm -f -- /app/vitest.{workspace,projects}.{ts,mts,cts,js,mjs,cjs,json}
install -m 0644 /tests/runtime.config.mjs "$scratch/runtime.config.mjs"
status=0
runuser -u node -- pnpm exec vitest run --config "$scratch/runtime.config.mjs" --reporter=default --reporter=json \\
    --outputFile.json="$scratch/report.json" '${tests.placement}' "\${regressions[@]}" \\
    > /logs/verifier/vitest.log 2>&1 || status=$?
node /tests/score.mjs "$scratch/report.json" "$status"
`);
}

interface Outcome {
  file: string; id: string; status: string; failures: string[];
}
export interface Outcomes {
  status: string; error?: string; reward: number | null; feature: Outcome[]; regressions: Outcome[];
}
interface Trial {
  trial_name?: string;
  finished_at?: string;
  environment_setup?: { finished_at?: string };
  verifier?: { finished_at?: string };
  verifier_result?: { rewards?: { reward?: number } };
  exception_info?: { exception_type: string; exception_message: string };
}

async function readJson<T>(path: string): Promise<T | undefined> {
  try {
    return JSON.parse(await readFile(path, 'utf8')) as T;
  } catch (error) {
    if (typeof error === 'object' && error && 'code' in error && error.code === 'ENOENT') return;
    if (error instanceof SyntaxError) throw new SyntaxError(`Invalid Harbor JSON at ${path}: ${error.message}`);
    throw error;
  }
}

async function trialResults(directory: string, depth = 2): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true });
  const children = entries.filter(entry => entry.isDirectory());
  const results = depth ? await Promise.all(
    children.map(entry => trialResults(join(directory, entry.name), depth - 1)),
  ) : [];
  return [...results.flat(), ...entries.filter(entry => entry.name === 'result.json').map(entry => join(directory, entry.name))];
}

export class HarborInfrastructureError extends Error {}

export function assertOutcomes(outcomes: Outcomes, phase: 'nop' | 'oracle' | 'mutation') {
  if (outcomes.status !== 'ok') throw new Error(outcomes.error ?? 'Invalid trial outcomes');
  if (!outcomes.regressions.length || !outcomes.regressions.every(test => test.status === 'passed') ||
      !outcomes.feature.length) throw new Error('Regression failure or missing feature results');
  const reward = outcomes.reward;
  if (phase === 'mutation') {
    if (reward === null || !(reward >= 0 && reward < 1) || !outcomes.feature.some(test =>
      test.status === 'failed' && test.failures.some(failure => /^AssertionError(?: \[[^\]]+\])?:/m.test(failure)))) {
      throw new Error('Mutation survived or failed without a behavioral assertion');
    }
  } else if (phase === 'nop') {
    if (reward !== 0 || !outcomes.feature.every(test => test.status === 'failed' &&
        test.failures.some(failure => /^AssertionError:.*FACTORY_FEATURE_ABSENT/m.test(failure)))) {
      throw new Error('Nop did not fail every feature test with a missing-behavior assertion');
    }
  } else if (reward !== 1 || !outcomes.feature.every(test => test.status === 'passed')) {
    throw new Error('Oracle did not pass every feature test');
  }
}

export async function validate(directory: string, output: string, agent: 'nop' | 'oracle', mutation = false) {
  const args = ['run', '-p', directory, '-a', agent, '-k', '1', '-o', output, '--no-delete', '-y'];
  console.log(`  Harbor ${mutation ? 'mutation (oracle)' : agent}`);
  const cwd = dirname(output);
  const trialKind = mutation ? 'mutation' : agent;
  const result = await run('harbor', args, cwd, 3_600_000, { PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' }, { maxOutput: 512 * 1024 });
  await json(join(cwd, trialKind + '-command.json'), { command: 'harbor', args, ...result });
  const files = await trialResults(output).catch(error => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  const trials = [];
  for (const file of files) {
    const trial = await readJson<Trial>(file).catch(error => {
      if (!(error instanceof SyntaxError)) throw error;
      const detail = (result.stderr || result.stdout).trim().slice(-1300);
      throw new HarborInfrastructureError(`${error.message} (Harbor exit ${result.code})${detail ? ': ' + detail : ''}`);
    });
    if (trial?.trial_name) trials.push({ file, trial });
  }
  if (trials.length !== 1) {
    throw new HarborInfrastructureError(`Harbor did not produce one trial (exit ${result.code}): ${(result.stderr || result.stdout).slice(-1000)}`);
  }
  const [{ trial, file }] = trials;
  const outcomes = await readJson<Outcomes>(join(dirname(file), 'verifier', 'outcomes.json'));
  const reward = trial.verifier_result?.rewards?.reward ?? null;
  await json(join(cwd, trialKind + '-evidence.json'), {
    trial: file, reward, durationMs: result.durationMs, outcomes, exception: trial.exception_info,
  });
  const exception = trial.exception_info?.exception_message ?? '';
  if (!trial.environment_setup?.finished_at ||
      trial.exception_info?.exception_type.toLowerCase().includes('environment') ||
      /Docker compose command failed|read-only file system|no space left on device/i.test(exception)) {
    const actionable = exception.split('\n').find(line => /failed to solve:|read-only file system|no space left on device/i.test(line));
    throw new HarborInfrastructureError(`Harbor environment failure: ${actionable ?? exception.slice(0, 500)}`);
  }
  if (outcomes?.status === 'collection_error') throw new Error(`Test collection or harness error: ${outcomes.error}`);
  if (reward === null) throw new Error(`Harbor null reward: ${JSON.stringify(trial.exception_info ?? null)}`);
  if (!trial.finished_at || !trial.verifier?.finished_at || trial.exception_info || result.code !== 0 || !outcomes ||
      outcomes.status !== 'ok' || outcomes.reward !== reward) {
    throw new Error(`Incomplete or inconsistent Harbor ${agent} trial`);
  }
  assertOutcomes(outcomes, trialKind);
  return { reward, durationMs: result.durationMs, feature: outcomes.feature, regressions: outcomes.regressions };
}
