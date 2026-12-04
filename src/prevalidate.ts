import { access, mkdir, readFile, readdir, rename, symlink } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertOutcomes } from './harbor.ts';
import type { Outcomes } from './harbor.ts';
import type { TestPlan } from './roles.ts';
import { checkout, git, json, run, safePath, write } from './system.ts';

type Phase = 'nop' | 'oracle' | 'mutation';
type Target = 'tests' | 'solution' | 'mutation';

export class CandidateFailure extends Error {
  readonly target: Target;

  constructor(target: Target, message: string) {
    super(message);
    this.target = target;
  }
}

export async function prevalidate(input: {
  directory: string; base: string; pristine: string; baseline: string; sourceRoot: string;
  tests: TestPlan; patch: string; mutationPatch: string; apis?: string[];
}) {
  const { directory, base, pristine, baseline, sourceRoot, tests } = input;
  const root = join(directory, 'checkout');
  const logs = join(directory, 'logs');
  await checkout(root, pristine, base);
  await mkdir(logs, { recursive: true });
  const require = createRequire(join(baseline, 'package.json'));
  const ts = require('typescript');
  const vitest = require.resolve('vitest/vitest.mjs');
  const dependencies = join(baseline, 'node_modules');
  await symlink(dependencies, join(root, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');
  for (const name of await readdir(root)) {
    if (/^vitest\.(?:workspace|projects)\.(?:[cm]?[jt]s|json)$/.test(name)) {
      await rename(join(root, name), join(directory, name));
    }
  }
  const sourceFile = join(root, tests.placement);
  const selected = [tests.placement, ...tests.regressions];
  if (new Set(selected).size !== selected.length || selected.some(file => !safePath(file) || !file.startsWith(sourceRoot + '/'))) {
    throw new CandidateFailure('tests', 'Invalid or duplicate paths in test plan');
  }
  await Promise.all(tests.regressions.map(file => git(root, 'cat-file', '-e', 'HEAD:' + file)));
  await write(sourceFile, tests.feature);
  await json(join(directory, 'fail_to_pass.json'), { file: tests.placement, tests: tests.featureIds });
  const inventory = join(directory, 'pass_to_pass.json');
  await json(inventory, { files: tests.regressions });
  const config = join(root, 'factory-vitest.config.mjs');
  const consoleSetup = await access(join(root, 'scripts/fail-on-console.ts')).then(() => true, () => false);
  await write(config, 'export default ' + JSON.stringify({
    root, resolve: { conditions: ['@zod/source'] },
    test: {
      include: selected, setupFiles: consoleSetup ? ['scripts/fail-on-console.ts'] : [],
      typecheck: { enabled: false }, isolate: true, retry: 0, maxWorkers: 2, minWorkers: 1,
    },
  }));
  const temporary = join(directory, 'tmp');
  await mkdir(temporary);
  const tempEnv = { TEMP: temporary, TMP: temporary, TMPDIR: temporary, FORCE_COLOR: '0' };

  async function trial(phase: Phase) {
    const output = join(logs, phase);
    await mkdir(output);
    const report = join(output, 'report.json');
    const result = await run(process.execPath, [
      vitest, 'run', '--config', config, '--reporter=default', '--reporter=json', '--outputFile.json=' + report,
    ], root, 120_000, tempEnv);
    const transcript = result.stdout + '\n' + result.stderr;
    await write(join(output, 'vitest.log'), transcript);
    const scorer = fileURLToPath(new URL('../templates/score.mjs', import.meta.url));
    const scored = await run(process.execPath, [scorer, report, String(result.code), root, directory, output], root, 10_000);
    if (scored.code !== 0) throw new Error(scored.stderr.trim());
    const outcomes = JSON.parse(await readFile(join(output, 'outcomes.json'), 'utf8')) as Outcomes;
    try {
      assertOutcomes(outcomes, phase);
    } catch (error) {
      const details = outcomes.feature.filter(test => test.status === 'failed')
        .flatMap(test => [test.id + ' ' + (test.failures[0] ?? '').split('\n')[0]]).slice(0, 6).join('\n');
      const target = phase === 'nop' ? 'tests' : phase === 'mutation' ? 'mutation' :
        /(?:feature\.test\.ts|TypeError:|AssertionError:)/.test(transcript) &&
        /\.required is not a function|expected .* to throw|(?:Cannot find module|Failed to load url).* imported from .*feature\.test/.test(transcript)
        ? 'tests' : 'solution';
      throw new CandidateFailure(target, `Local ${phase}: ${String(error)}\n${details}\n${transcript.slice(-2000)}\nLog: ${output}`);
    }
    return outcomes;
  }

  async function apply(name: 'solution' | 'mutation', patch: string) {
    const file = join(directory, name + '.patch');
    await write(file, patch);
    try {
      const paths = (await git(root, 'apply', '--numstat', '-z', '--', file)).split('\0').filter(Boolean);
      if (!paths.length || paths.some(entry => {
        const path = entry.split('\t')[2] ?? '';
        return !safePath(path) || !path.startsWith(sourceRoot + '/') || !path.endsWith('.ts') ||
          /(?:^|\/)(?:tests?|__tests__|fixtures|benchmarks?)(?:\/|$)|\.(?:test|spec)\.ts$/.test(path);
      })) throw new Error('Patch paths must stay within production TypeScript source');
      await git(root, 'apply', '--check', '--', file);
      await git(root, 'apply', ...(name === 'solution' ? ['--index'] : []), '--', file);
    } catch (error) {
      throw new CandidateFailure(name, String(error));
    }
  }

  const tsConfig = join(root, sourceRoot === 'src' ? '' : sourceRoot.replace(/\/src$/, ''), 'tsconfig.json');
  const parsed = ts.getParsedCommandLineOfConfigFile(tsConfig, { noEmit: true }, {
    ...ts.sys, onUnRecoverableConfigFileDiagnostic: (diagnostic: unknown) => { throw new Error(String(diagnostic)); },
  });
  if (!parsed || parsed.errors.length) throw new Error('Could not load pinned TypeScript configuration at ' + tsConfig);
  function diagnosticsFor(rootNames: string[]) {
    const program = ts.createProgram({ rootNames, options: parsed.options });
    return ts.getPreEmitDiagnostics(program).filter((diagnostic: { file?: { fileName: string } }) =>
      !diagnostic.file || rootNames.includes(resolve(diagnostic.file.fileName)));
  }
  const format = (diagnostics: Parameters<typeof ts.formatDiagnostics>[0]) => ts.formatDiagnostics(diagnostics, {
    getCurrentDirectory: () => root, getCanonicalFileName: (name: string) => name, getNewLine: () => '\n',
  });
  if (input.apis) {
    const members = input.apis.map(api => /^\s*(Zod\w+)(?:\.prototype)?\.(\w+)\s*\(/.exec(api));
    const names = input.apis.map(api => /(?:^|\.)(\w+)\s*\(/.exec(api)?.[1]).filter(Boolean);
    const errors = diagnosticsFor([sourceFile]).filter((diagnostic: {
      code: number; start?: number; length?: number; file?: { text: string }; messageText: unknown;
    }) => {
      // A missing method cannot supply contextual parameter types until the patch is applied.
      if (diagnostic.code === 7006 && diagnostic.file && diagnostic.start !== undefined) {
        const parameter = ts.getTokenAtPosition(diagnostic.file, diagnostic.start).parent;
        const callback = parameter?.parent;
        const call = callback?.parent;
        if (parameter && ts.isParameter(parameter) && callback && ts.isArrowFunction(callback) &&
            call && ts.isCallExpression(call) && call.arguments.includes(callback) &&
            ts.isPropertyAccessExpression(call.expression) && names.includes(call.expression.name.text)) return false;
      }
      if (![2339, 2551, 2305].includes(diagnostic.code) || diagnostic.start === undefined) return true;
      const name = diagnostic.file?.text.slice(diagnostic.start, diagnostic.start + diagnostic.length!);
      const receiver = members.find(match => match?.[2] === name);
      return !name || !names.includes(name) || (receiver && !String(diagnostic.messageText).includes(receiver[1]));
    });
    const cleanLog = format(errors);
    await write(join(logs, 'typescript-base.log'), cleanLog);
    if (errors.length) throw new CandidateFailure('tests', 'Local pinned API check:\n' + cleanLog.slice(0, 2600));
  }
  const nop = await trial('nop');
  await json(inventory, { files: tests.regressions, tests: nop.regressions.map(test => [test.file, test.id]).sort() });
  await apply('solution', input.patch);
  const changed = (await git(root, 'diff', '--cached', '--name-only')).trim().split(/\r?\n/);
  const diagnostics = diagnosticsFor([...changed.map(file => resolve(root, file)), sourceFile]);
  const typeLog = format(diagnostics);
  await write(join(logs, 'typescript.log'), typeLog);
  if (diagnostics.length) {
    const target = diagnostics.some((diagnostic: { file?: { fileName: string } }) =>
      !diagnostic.file || relative(root, diagnostic.file.fileName).replaceAll('\\', '/') !== tests.placement) ? 'solution' : 'tests';
    throw new CandidateFailure(target, 'Local TypeScript check:\n' + typeLog.slice(0, 2600));
  }
  const oracle = await trial('oracle');
  await apply('mutation', input.mutationPatch);
  const mutation = await trial('mutation');
  return { nop: nop.reward, oracle: oracle.reward, mutation: mutation.reward };
}
