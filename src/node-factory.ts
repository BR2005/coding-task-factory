import { cp, mkdir, mkdtemp, readFile, rename } from 'node:fs/promises';
import { loadEnvFile, env } from 'node:process';
import { stripTypeScriptTypes } from 'node:module';
import { join, posix, resolve } from 'node:path';
import { randomBytes } from 'node:crypto';
import { assertOutcomes, HarborInfrastructureError, validate } from './harbor.ts';
import type { Outcomes } from './harbor.ts';
import { ask, ModelError, Source } from './model.ts';
import type { ModelConfig } from './model.ts';
import { cleanGit, detectNode, fetchPinned, repositoryRequest } from './repository.ts';
import type { NodeProfile } from './repository.ts';
import { dockerCommand, makeEnvironment, offlineRun, packageNodeTask } from './node-package.ts';
import { checked, json, object, safePath, string, strings, write } from './system.ts';

const text = { type: 'string', minLength: 1 };
const schema = (properties: Record<string, unknown>) => ({
  type: 'object', properties, required: Object.keys(properties), additionalProperties: false,
});
const codeFile = /\.(?:[cm]?[jt]s|tsx)$/;
type Request = { url: string; ref: string; idea?: string; inspect?: boolean };
type Progress = (event: { stage: string; message: string; run?: string }) => void;

function modelConfig(repositoryLabel: string): ModelConfig {
  try {
    loadEnvFile();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const key = env.FACTORY_MODEL_API_KEY || env.OPENAI_API_KEY;
  if (!env.FACTORY_MODEL || !key) throw new Error('Set FACTORY_MODEL and FACTORY_MODEL_API_KEY or OPENAI_API_KEY before generating');
  const timeoutMs = Math.min(Number(env.FACTORY_MODEL_TIMEOUT_MS) || 180_000, 240_000);
  return { name: env.FACTORY_MODEL, key, timeoutMs, base: env.FACTORY_MODEL_BASE_URL || 'https://api.openai.com/v1',
    repositoryLabel, reasoningEffort: env.FACTORY_MODEL_REASONING_EFFORT, structuredOutput: true };
}

const isProduction = (file: string, profile: NodeProfile) => codeFile.test(file) &&
  profile.sourceRoots.some(root => file.startsWith(root + '/')) &&
  !/(?:^|\/)(?:tests?|__tests__|fixtures)(?:\/|$)|\.(?:test|spec)\./.test(file);

async function inspect(source: Source, file: string, start = 1, lines = 45) {
  return '<tracked path="' + file + '">\n' + await source.inspect({ action: 'read', query: file, start, lines }) + '\n</tracked>';
}

function excerptAt(source: string, term: string) {
  const offset = source.split('\n').findIndex(line => line.includes(term));
  return Math.max(1, offset + 1);
}

async function proposeTask(cfg: ModelConfig, base: Source, upstream: Source | undefined, profile: NodeProfile, idea: string, feedback: string) {
  const terms = idea.toLowerCase().match(/[a-z][a-z\d]{3,}/g) ?? [];
  const score = (file: string) => terms.filter(term => file.toLowerCase().includes(term)).length;
  const ranked = [...base.files].filter(file => isProduction(file, profile)).sort((a, b) => score(b) - score(a));
  const selected = ranked.slice(0, 2);
  const seed = await Promise.all([...selected, 'package.json'].map(path => inspect(base, path, 1, 25)));
  const publicEntries = [...base.files].filter(file => /^[\w-]+\.[cm]?[jt]s$/.test(file)).slice(0, 12);
  const primaryTests = [...profile.testFiles].sort((a, b) => score(b) - score(a)).slice(0, 16);
  return ask(cfg, 'assignment writer', `
Propose one additive feature with one new callable public API. Prefer a small change to one tracked
class or named export. It must be testable offline using existing dependencies and compatible with
the detected runner ${profile.runner}. Do not rename an existing API or propose a feature already
available through an equivalent public API. For a class method the probe must be
"ClassName.prototype.methodName"; for a new named export it must be "functionName".
Use a real tracked import entry, root or under one of ${JSON.stringify(profile.sourceRoots)}.
Define all observable behavior and arguments with 2 to 4 criteria. Do not list novelty as a criterion.
Idea to investigate, if supplied: ${JSON.stringify(idea)}
Prior attempt failure: ${feedback.slice(0, 900)}
Possible source files: ${JSON.stringify(ranked.slice(0, 24))}
Possible public entry files: ${JSON.stringify(publicEntries)}
Nearby tracked tests: ${JSON.stringify(primaryTests)}
${seed.join('\n')}
Return slug, title, requirement, criteria, probe, publicFile and sourceFile. Use fully qualified
probe names, with no api prefix. The requirement is the user-facing contract.
`, upstream ? { base, upstream } : { base }, async result => {
    const assignment = {
      slug: string(result.slug).trim(), title: string(result.title), requirement: string(result.requirement),
      criteria: strings(result.criteria, 2, 4), probe: string(result.probe).trim(),
      publicFile: string(result.publicFile).trim(), sourceFile: string(result.sourceFile).trim(),
    };
    if (!/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(assignment.slug) || assignment.slug.length > 55 ||
        !/^(?:[A-Z]\w*\.prototype\.)?[a-zA-Z]\w*$/.test(assignment.probe) ||
        !base.files.has(assignment.sourceFile) || !isProduction(assignment.sourceFile, profile) ||
        !base.files.has(assignment.publicFile) || !(publicEntries.includes(assignment.publicFile) || isProduction(assignment.publicFile, profile))) {
      throw new Error('Expected a supported new callable API and tracked production/public files');
    }
    if (!assignment.probe.includes('.') && assignment.publicFile !== assignment.sourceFile) {
      throw new Error('For a named export, the public import file must be the implementation file');
    }
    const member = assignment.probe.split('.').at(-1)!;
    const keyTest = new RegExp('(?:^|[^\\w$])' + member + '\\s*(?:\\(|=|:)','m');
    let upstreamChecked = false;
    for (const tree of [base, upstream]) {
      if (!tree?.files.has(assignment.sourceFile) || !tree.files.has(assignment.publicFile)) continue;
      for (const path of new Set([assignment.sourceFile, assignment.publicFile])) {
        const contents = await readFile(join(tree.cwd, path), 'utf8');
        if (keyTest.test(contents)) throw new Error('The proposed name is already implemented in ' + path);
        await inspect(tree, path, excerptAt(contents, assignment.probe.split('.')[0]), 18);
      }
      if (tree === upstream) upstreamChecked = true;
    }
    return { ...assignment, baseEvidence: [...base.inspected], upstreamEvidence: [...(upstream?.inspected ?? [])], upstreamChecked };
  }, schema({ slug: text, title: text, requirement: text, criteria: { type: 'array', items: text, minItems: 2, maxItems: 4 },
    probe: text, publicFile: text, sourceFile: text }), true);
}
type Assignment = Awaited<ReturnType<typeof proposeTask>>;

const description = (a: Assignment) => a.requirement + '\n' + a.criteria.map(value => '- ' + value).join('\n');
const instruction = (a: Assignment) => '# ' + a.title + '\n\n' + description(a) + '\n\n' +
  'Keep changes within production source. Preserve the existing public behavior outside this feature.\n';

async function nodeTests(cfg: ModelConfig, base: Source, profile: NodeProfile, a: Assignment, feedback: string) {
  const affinity = a.sourceFile.split('/').at(-1)!.split('.')[0].toLowerCase();
  const list = [...profile.testFiles].sort((x, y) => Number(y.toLowerCase().includes(affinity)) - Number(x.toLowerCase().includes(affinity)));
  const testFile = list.find(path => !path.includes('/fixtures/'))!;
  const nearby = [testFile, ...list.filter(path => path !== testFile && posix.dirname(path) === posix.dirname(testFile)), ...list].slice(0, 12);
  const supported = [...new Set(nearby)];
  const example = await inspect(base, testFile, 1, 32);
  const exported = await inspect(base, a.publicFile, 1, 24);
  const method = a.probe.split('.').at(-1)!;
  const receiver = a.probe.includes('.prototype.') ? a.probe.split('.')[0] : undefined;
  const source = await readFile(join(base.cwd, a.publicFile), 'utf8');
  const defaultExport = receiver && new RegExp(
    '\\bexport\\s+default\\s+(?:class\\s+)?' + receiver + '\\b|\\bmodule\\.exports\\s*=\\s*' + receiver + '\\b',
  ).test(source);
  const constructor = receiver ? await inspect(base, a.sourceFile, excerptAt(
    await readFile(join(base.cwd, a.sourceFile), 'utf8'), 'constructor('), 12) : '';
  function fixture(value: unknown, expectArray: boolean) {
    const raw = string(value);
    if (raw.length > 850) throw new Error('Keep fixture data short');
    const parsed: unknown = JSON.parse(raw);
    if (expectArray && !Array.isArray(parsed)) throw new Error('Constructor and call arguments must be JSON arrays');
    return raw;
  }
  const result = await ask(cfg, 'test writer', `
${description(a)}
Supply data for every acceptance criterion. The factory constructs ${receiver ?? 'the function call'},
calls ${method} with the specified arguments, and asserts the expected JSON result.
Each case has a title and three strings containing valid JSON:
- constructorArgs: an array of arguments passed to the constructor, or "[]" for a standalone function.
  For a constructor that accepts a record, an example is "[{\"x\":\"a\"}]".
- args: an array of arguments passed to the API. For an API that takes a list of two names, use "[[\"x\",\"y\"]]".
  A single empty list argument is "[[]]", while no arguments is "[]".
- expected: a JSON result such as "true", "false", or a JSON object.
Choose different inputs for the acceptance criteria. Use no code in these fields. Choose one or two distinct
regression files from the following tracked list: ${JSON.stringify(supported)}.
Each case constructs a fresh instance. Populate its initial state through constructorArgs using
the constructor examples below. A positive lookup needs matching data in the constructor.
For case-insensitive matching, use different casing in the constructor and call.
Prior attempt feedback: ${feedback.slice(0, 650)}
${exported}
${constructor}
${example}
Return cases with title, constructorArgs, args, expected, and regressions as tracked paths.
`, { base }, result => {
    if (!Array.isArray(result.cases) || result.cases.length < a.criteria.length || result.cases.length > 6) {
      throw new Error('Expected a case for each acceptance criterion, up to six');
    }
    const cases = result.cases.map((value, index) => {
      const item = object(value);
      const args = fixture(item.args, true);
      const ctor = fixture(item.constructorArgs, true);
      const expected = fixture(item.expected, false);
      return { title: (index + 1) + '. ' + string(item.title).trim(), args, ctor, expected };
    });
    if (new Set(cases.map(test => JSON.stringify([JSON.parse(test.ctor), JSON.parse(test.args)]))).size !== cases.length) {
      throw new Error('Use different constructor and call inputs for every case');
    }
    const regressions = strings(result.regressions, 1, 2);
    if (regressions.some(file => !supported.includes(file))) throw new Error('Choose a regression from the provided list');
    return { cases, regressions };
  }, schema({ cases: { type: 'array', items: schema({ title: text, constructorArgs: text, args: text, expected: text }), minItems: a.criteria.length, maxItems: 6 },
    regressions: { type: 'array', items: { type: 'string', enum: supported }, minItems: 1, maxItems: 2 } }), true);
  const directory = posix.dirname(testFile);
  const esm = profile.module === 'esm' || profile.runner === 'vitest';
  const file = 'feature.test' + (esm ? '.mjs' : '.cjs');
  let importPath = posix.relative(directory, a.publicFile);
  if (!importPath.startsWith('.')) importPath = './' + importPath;
  const setup = esm
    ? `import assert from 'node:assert/strict';\nimport * as api from ${JSON.stringify(importPath)};\n` +
      (profile.runner === 'vitest' ? "import { it } from 'vitest';\n" : '')
    : `const assert = require('node:assert/strict');\nconst api = require(${JSON.stringify(importPath)});\n`;
  const constructorBinding = defaultExport ? (esm ? 'api.default' : 'api') : 'api.' + receiver;
  const probe = receiver ? constructorBinding + '.prototype.' + method : 'api.' + method;
  const decode = (raw: string) => 'JSON.parse(' + JSON.stringify(raw) + ')';
  const feature = setup + result.cases.map(({ title, args, ctor, expected }) =>
    `\nit(${JSON.stringify(title)}, () => {\n` +
    (receiver ? `  const instance = new ${constructorBinding}(...${decode(ctor)});\n` : '') +
    `  if (typeof ${probe} !== 'function') {\n` +
    "    const missing = new Error('FACTORY_FEATURE_ABSENT');\n    missing.name = 'AssertionError';\n    throw missing;\n  }\n" +
    `  assert.deepEqual(${receiver ? 'instance' : 'api'}.${method}(...${decode(args)}), ${decode(expected)});\n});\n`).join('');
  stripTypeScriptTypes(feature, { mode: 'transform' });
  return { feature, placement: posix.join(directory, file), ids: result.cases.map(test => test.title), regressions: result.regressions };
}

async function nodeSolution(cfg: ModelConfig, base: Source, directory: string, a: Assignment, profile: NodeProfile) {
  const source = (await readFile(join(base.cwd, a.sourceFile), 'utf8')).replaceAll('\r\n', '\n');
  const names = a.probe.split('.');
  const method = names.at(-1)!;
  const className = names.length === 3 ? names[0] : undefined;
  const excerpts = [
    await inspect(base, a.sourceFile, excerptAt(source, className ? 'class ' + className : 'export'), 60),
    await inspect(base, a.sourceFile, excerptAt(source, '  has('), 25),
  ];
  const parts = await ask(cfg, 'solution writer', `
${description(a)}
Implement only the new ${className ? 'instance method in class ' + className : 'named export'} ${method}.
Return parameters as text inside the parentheses, body as the statements inside the braces, and
mutantBody as the same signature's intentionally incorrect statements, so a feature test can detect
a specific behavioral difference. The factory writes the signature and braces. Use existing local
helper APIs. Do not include the surrounding declaration or imports. Keep both bodies short.
${excerpts.join('\n')}
`, { base }, output => {
    const parameters = typeof output.parameters === 'string' ? output.parameters.trim() : '';
    const body = string(output.body).trim();
    const mutant = string(output.mutantBody).trim();
    if (body === mutant || body.length > 1300 || mutant.length > 1300 || /[{};\n]/.test(parameters)) {
      throw new Error('Return one short reference body and a different behavioral mutant body');
    }
    const member = (content: string) => `${method}(${parameters}) {\n  ${content.replaceAll('\n', '\n  ')}\n}`;
    stripTypeScriptTypes('class Internal {\n' + member(body) + '\n' + '}', { mode: 'transform' });
    stripTypeScriptTypes('class Internal {\n' + member(mutant) + '\n' + '}', { mode: 'transform' });
    return { parameters, body, mutant };
  }, schema({ parameters: { type: 'string' }, body: text, mutantBody: text }), true);
  function insert(body: string) {
    const block = `${method}(${parts.parameters}) {\n  ${body.replaceAll('\n', '\n  ')}\n}`;
    if (!className) {
      const commonjs = a.sourceFile.endsWith('.cjs') || (a.sourceFile.endsWith('.js') && profile.module === 'commonjs');
      return source + '\n' + (commonjs ? 'exports.' + method + ' = function ' : 'export function ') + block + '\n';
    }
    const candidates = [...source.matchAll(new RegExp('^(?:export (?:default )?)?class ' + className +
      '(?: extends [^\\n{]+)?\\s*\\{', 'gm'))];
    if (candidates.length !== 1) throw new Error('Could not identify one exact class declaration in ' + a.sourceFile);
    const point = candidates[0].index! + candidates[0][0].length;
    return source.slice(0, point) + '\n  ' + block.replaceAll('\n', '\n  ') + '\n' + source.slice(point);
  }
  await cp(base.cwd, directory, { recursive: true });
  const result = await (async () => {
    await write(join(directory, a.sourceFile), insert(parts.body));
    await cleanGit(directory, ['add', '--', a.sourceFile]);
    const patch = await cleanGit(directory, ['diff', '--cached', '--binary', '--no-ext-diff', 'HEAD']);
    await write(join(directory, a.sourceFile), insert(parts.mutant));
    const mutationPatch = await cleanGit(directory, ['diff', '--binary', '--no-ext-diff', '--', a.sourceFile]);
    if (!patch || !mutationPatch) throw new Error('The reference and mutation must both change the pinned source');
    return { patch, mutationPatch };
  })();
  const patchFile = join(directory, 'reference.patch');
  await write(patchFile, result.patch);
  await cleanGit(base.cwd, ['apply', '--check', '--', patchFile]);
  return result;
}

export async function runRepository(input: Request, outputRoot = resolve('repository-runs'), progress: Progress = () => {}) {
  const request = repositoryRequest(input.url, input.ref);
  if (input.idea && input.idea.length > 500) throw new Error('A feature idea can have at most 500 characters');
  const repositoryRoot = join(outputRoot, request.id.replace('/', '--'));
  await mkdir(repositoryRoot, { recursive: true });
  const directory = await mkdtemp(join(repositoryRoot, 'run-'));
  const manifestFile = join(directory, 'manifest.json');
  const started = Date.now();
  const manifest: Record<string, unknown> = { ...request, status: 'running', startedAt: new Date().toISOString(), rejections: [], tasks: [] };
  const rejected = manifest.rejections as { attempt: number; stage: string; reason: string }[];
  let stage = 'fetch';
  const update = async (next: string, message: string) => {
    stage = next;
    manifest.stage = next;
    manifest.durationMs = Date.now() - started;
    await json(manifestFile, manifest);
    progress({ stage: next, message, run: directory });
    console.log(message);
  };
  try {
    await update('fetch', 'Fetching ' + request.url + ' at ' + request.ref);
    const checkout = join(directory, 'checkout');
    const pinned = await fetchPinned(checkout, request);
    manifest.baseCommit = pinned.sha;
    manifest.checkout = { files: pinned.files.length, bytes: pinned.bytes };
    const profile = await detectNode(checkout, pinned.files);
    manifest.profile = profile;
    await update('detect', `${profile.language} / ${profile.manager} / ${profile.runner}, commit ${pinned.sha}`);
    if (input.inspect) {
      manifest.status = 'inspected';
      await update('complete', 'Repository inspection complete');
      return { directory, manifest };
    }
    const model = modelConfig(request.id);
    manifest.model = model.name;
    const harbor = await checked('harbor', ['--version'], directory);
    if (!/\b0\.25\.\d+\b/.test(harbor)) throw new Error('Expected Harbor 0.25.x, received ' + harbor.trim());
    if ((await checked('docker', ['info', '--format', '{{.OSType}}'], directory)).trim() !== 'linux') {
      throw new Error('A running Linux Docker engine is required');
    }
    await checked('docker', ['compose', 'version'], directory);
    const environment = join(directory, 'environment');
    await makeEnvironment(environment, checkout, pinned.sha, profile);
    const suffix = randomBytes(6).toString('hex');
    const image = 'factory-node-' + suffix;
    await update('environment', 'Building the pinned dependency image from the npm lockfile');
    await dockerCommand(['build', '--tag', image, '--progress', 'plain', environment], directory, 600_000,
      join(environment, 'build-command.json'));
    await update('baseline', 'Running the detected build and baseline tests in a network-disabled container');
    await offlineRun(join(directory, 'baseline'), image, image + '-baseline', 'baseline', profile);
    manifest.baselineEvidence = join(directory, 'baseline', 'command.json');
    let upstream: Source | undefined;
    try {
      const upstreamDirectory = join(directory, 'upstream');
      const latest = await fetchPinned(upstreamDirectory, { ...request, ref: 'HEAD' });
      manifest.upstreamCommit = latest.sha;
      upstream = await Source.open(upstreamDirectory);
    } catch (error) {
      manifest.upstreamCheck = 'incomplete: ' + String(error);
    }
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const attemptDir = join(directory, 'attempt-' + attempt);
        await mkdir(attemptDir);
        await update('proposal', 'Generating candidate ' + attempt + ' of 3');
        const a = await proposeTask(model, await Source.open(checkout), upstream && await Source.open(upstream.cwd),
          profile, input.idea || env.FACTORY_REPOSITORY_IDEA || '', rejected.at(-1)?.reason ?? '');
        await json(join(attemptDir, 'assignment.json'), a);
        await update('test-writer', 'Generating grading tests for ' + a.title);
        const tests = await nodeTests(model, await Source.open(checkout), profile, a, rejected.at(-1)?.reason ?? '');
        if (pinned.files.includes(tests.placement)) throw new Error('Feature test would overwrite a tracked file');
        await json(join(attemptDir, 'test-plan.json'), tests);
        await update('solution-writer', 'Generating and checking the reference patch');
        const solution = await nodeSolution(model, await Source.open(checkout), join(attemptDir, 'solution-writer'), a, profile);
        const id = a.slug + '-' + pinned.sha.slice(0, 8);
        const mutationDirectory = join(attemptDir, 'mutant', id);
        const packageDirectory = join(attemptDir, 'staged', id);
        const task = { ...tests, id, environment, profile, url: request.url, sha: pinned.sha, instruction: instruction(a),
          patch: solution.patch, checkout, upstream: a.upstreamChecked ? String(manifest.upstreamCommit) : null };
        await packageNodeTask({ ...task, directory: packageDirectory });
        await packageNodeTask({ ...task, directory: mutationDirectory, mutationPatch: solution.mutationPatch });
        await update('offline-validation', 'Checking nop, oracle, and mutation in isolated Docker containers');
        for (const phase of ['nop', 'oracle', 'mutation'] as const) {
          const outcomes: Outcomes = await offlineRun(join(attemptDir, 'offline', phase), image, image + '-' + attempt + '-' + phase,
            phase, profile, phase === 'mutation' ? mutationDirectory : packageDirectory);
          try {
            assertOutcomes(outcomes, phase);
          } catch (error) {
            const featureFailures = outcomes.feature.filter(test => test.status === 'failed').slice(0, 3)
              .map(test => test.id + ': ' + (test.failures[0]?.split(/\r?\n\s*at /)[0] ?? '').slice(0, 180));
            throw new Error(String(error) + (featureFailures.length ? '\n' + featureFailures.join('\n') : ''));
          }
          if (phase === 'nop') {
            const inventory = { files: tests.regressions, tests: outcomes.regressions.map(test =>
              [test.file, test.id]).sort() };
            await Promise.all([packageDirectory, mutationDirectory].map(path =>
              json(join(path, 'tests/pass_to_pass.json'), inventory)));
          }
        }
        await update('harbor', 'Running official Harbor nop, oracle, and mutation trials');
        const nop = await validate(packageDirectory, join(attemptDir, 'nop'), 'nop');
        const oracle = await validate(packageDirectory, join(attemptDir, 'oracle'), 'oracle');
        const mutation = await validate(mutationDirectory, join(attemptDir, 'mutation'), 'oracle', true);
        const tasks = join(directory, 'tasks');
        await mkdir(tasks);
        const published = join(tasks, id);
        await rename(packageDirectory, published);
        manifest.tasks = [{ id, title: a.title, path: published, evidence: attemptDir, attempt,
          rewards: { nop: nop.reward, oracle: oracle.reward, mutation: mutation.reward },
          counts: { feature: oracle.feature.length, regression: oracle.regressions.length },
          durationsMs: { nop: nop.durationMs, oracle: oracle.durationMs, mutation: mutation.durationMs },
          mutationDetectedBy: mutation.feature.filter(test => test.status === 'failed').map(test => test.id) }];
        manifest.status = 'complete';
        await update('complete', 'Published ' + id);
        return { directory, manifest };
      } catch (error) {
        rejected.push({ attempt, stage, reason: String(error) });
        await update('retry', 'Rejected candidate ' + attempt + ': ' + String(error));
        if (error instanceof HarborInfrastructureError || error instanceof ModelError || attempt === 3) throw error;
      }
    }
    throw new Error('Candidate retry budget exhausted');
  } catch (error) {
    manifest.status = 'failed';
    manifest.error = String(error);
    await update('failed', String(error));
    throw new Error(String(error) + '\nEvidence: ' + manifestFile);
  }
}
