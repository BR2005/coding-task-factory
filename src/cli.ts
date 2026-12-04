import { access, copyFile, mkdir, mkdtemp, readFile, rename } from 'node:fs/promises';
import { loadEnvFile, env } from 'node:process';
import { basename, delimiter, dirname, join, relative, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { HarborInfrastructureError, packageTask, validate } from './harbor.ts';
import { ModelError, Source } from './model.ts';
import type { ModelConfig } from './model.ts';
import { alignAssignment, propose, repairMutation, repairReference, repairTests, writeSolution, writeTests } from './roles.ts';
import type { Assignment, Solution, TestPlan } from './roles.ts';
import { CandidateFailure, prevalidate } from './prevalidate.ts';
import { runRepository } from './node-factory.ts';
import { checked, checkout, git, json, object, repository, run, string, strings, upstreamUrl } from './system.ts';

const usage = `Coding Task Factory

node --experimental-strip-types src/cli.ts --zod /path/to/zod --ref v4.1.12 --count 1
node --experimental-strip-types src/cli.ts --repo https://github.com/owner/repo --ref tag

  --zod       Local clone of colinhacks/zod
  --repo      Public GitHub repository for the remote Node adapter
  --idea      Optional feature idea for --repo
  --inspect   Detect the remote profile without running code or using a model
  --ref       Git release tag or commit
  --count     Number of slots, 1 or 5 without --retry-slot (default 1)
  --attempts  Attempts per task, 1–8 (default 3)
  --resume-assignment  Reuse a saved assignment.json for the first requested slot
  --reuse-baseline     Use a successful baseline manifest for this commit
  --retry-slot         Start at this slot using the prior batch in --reuse-baseline
  --prevalidate-only   Run local candidate checks and save the candidate
  --regenerate-tests   Generate a fresh grader and retain the resumed reference
  --regenerate-solution  Generate a fresh reference and mutation
  --regenerate-mutation  Generate a fresh mutation and retain the resumed grader and reference
  --out       Output root (default current directory)
  --help      Show this usage
`;

const domains = [
  'object shape composition and object key handling',
  'collection schema validation and aggregation',
  'structured validation diagnostics and error formatting',
  'primitive transformations or normalization',
  'metadata, registries or schema export where available in this base',
];

class RepairExhausted extends Error {}

async function savedCandidate(path: string, id: string): Promise<{ tests: TestPlan; solution: Solution } | undefined> {
  const directory = dirname(path);
  const read = (file: string) => readFile(file, 'utf8');
  const snapshot = join(directory, 'candidate.json');
  if (await access(snapshot).then(() => true, () => false)) return JSON.parse(await read(snapshot));
  const task = join(directory, 'package', id);
  if (!await access(task).then(() => true, () => false)) return;
  const feature = JSON.parse(await read(join(task, 'tests', 'fail_to_pass.json')));
  const regressions = JSON.parse(await read(join(task, 'tests', 'pass_to_pass.json')));
  return {
    tests: {
      placement: string(feature.file), featureIds: strings(feature.tests, 1, 24), regressions: strings(regressions.files, 2, 6),
      feature: await read(join(task, 'tests', 'feature.test.ts')),
    },
    solution: {
      patch: await read(join(task, 'solution', 'feature.patch')),
      mutationPatch: await read(join(directory, 'mutation-package', id, 'solution', 'mutation.patch')),
      mutationReason: 'Mutation from saved Ollama candidate. See mutation.patch.',
    },
  };
}

async function harborCandidateError(directory: string, phase: 'nop' | 'oracle' | 'mutation', error: unknown) {
  if (error instanceof HarborInfrastructureError) throw error;
  const evidence = await readFile(join(directory, phase + '-evidence.json'), 'utf8').then(JSON.parse).catch(() => undefined);
  const logfile = evidence?.trial ? join(dirname(evidence.trial), 'verifier', 'vitest.log') : undefined;
  const log = logfile ? await readFile(logfile, 'utf8').catch(() => '') : '';
  const lines = log.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '').split(/\r?\n/);
  const errors = lines.filter(line => /error|failed|expected|assertion/i.test(line)).slice(0, 20);
  return new CandidateFailure(phase === 'nop' ? 'tests' : phase === 'mutation' ? 'mutation' : 'solution',
    `Harbor ${phase}: ${String(error)}\n${errors.join('\n')}\n${logfile ?? ''}`);
}

async function main() {
  const { values } = parseArgs({
    options: { zod: { type: 'string' }, repo: { type: 'string' }, idea: { type: 'string' }, inspect: { type: 'boolean' },
      ref: { type: 'string' }, count: { type: 'string' },
      attempts: { type: 'string' }, out: { type: 'string' }, help: { type: 'boolean' },
      'resume-assignment': { type: 'string' }, 'reuse-baseline': { type: 'string' }, 'retry-slot': { type: 'string' },
      'prevalidate-only': { type: 'boolean' }, 'regenerate-tests': { type: 'boolean' }, 'regenerate-solution': { type: 'boolean' },
      'regenerate-mutation': { type: 'boolean' } },
  });
  if (values.help) {
    console.log(usage);
    return;
  }
  if (values.repo) {
    if (values.zod || values['retry-slot'] || values['resume-assignment'] || values['reuse-baseline'] ||
        values['prevalidate-only'] || values['regenerate-tests'] || values['regenerate-solution'] ||
        values['regenerate-mutation'] || values.attempts || (values.count && values.count !== '1')) {
      throw new Error('The remote adapter generates one task per run and does not use legacy Zod options');
    }
    if (!values.ref) throw new Error('--repo requires --ref (tag, branch, commit or HEAD)');
    const result = await runRepository({ url: values.repo, ref: values.ref, idea: values.idea, inspect: values.inspect },
      values.out ? resolve(values.out) : undefined);
    console.log('Manifest:', join(result.directory, 'manifest.json'));
    return;
  }
  if (values.inspect || values.idea) throw new Error('--inspect and --idea require --repo');
  const count = Number(values.count ?? '1');
  const attempts = Number(values.attempts ?? '3');
  const retrySlot = values['retry-slot'] === undefined ? undefined : Number(values['retry-slot']);
  if (!Number.isInteger(count) || count < 1 || (retrySlot === undefined && ![1, 5].includes(count)) ||
      !Number.isInteger(attempts) || attempts < 1 || attempts > 8) throw new Error(usage);
  if (values['prevalidate-only'] && count !== 1) throw new Error('--prevalidate-only requires --count 1');
  if (retrySlot !== undefined && (!Number.isInteger(retrySlot) || retrySlot < 2 || retrySlot > domains.length ||
      retrySlot + count - 1 > domains.length || !values['reuse-baseline'])) {
    throw new Error('--retry-slot requires a slot range within 2 to 5 and the prior batch in --reuse-baseline');
  }
  try {
    loadEnvFile();
  } catch (error) {
    if (typeof error !== 'object' || !error || !('code' in error) || error.code !== 'ENOENT') throw error;
  }

  const out = resolve(values.out ?? '.');
  const runs = join(out, '.factory', 'runs');
  const resumePath = values['resume-assignment'] ? resolve(values['resume-assignment']) : undefined;
  const isRunRoot = (path: string) => basename(path) === 'runs' && basename(dirname(path)) === '.factory';
  if ((values['regenerate-tests'] || values['regenerate-mutation'] || values['regenerate-solution']) && !resumePath) {
    throw new Error('Regenerating a component requires --resume-assignment');
  }
  if (resumePath) {
    const savedRuns = dirname(dirname(dirname(resumePath)));
    const savedSlot = new RegExp(`^generation-[\\w-]+[\\\\/]slot-${retrySlot ?? 1}-attempt-[1-8][\\\\/]assignment\\.json$`);
    if (!isRunRoot(savedRuns) ||
        !savedSlot.test(relative(savedRuns, resumePath))) {
      throw new Error('--resume-assignment requires a saved assignment.json for this slot under .factory/runs');
    }
  }
  await mkdir(runs, { recursive: true });
  const runDir = await mkdtemp(join(runs, 'generation-'));
  const manifestPath = join(runDir, 'manifest.json');
  const modelTimeoutMs = Number(env.FACTORY_MODEL_TIMEOUT_MS?.trim() || '180000');
  const model: ModelConfig = {
    name: env.FACTORY_MODEL?.trim() ?? '',
    key: env.FACTORY_MODEL_API_KEY?.trim() || env.OPENAI_API_KEY?.trim() || '',
    base: env.FACTORY_MODEL_BASE_URL?.trim() || 'https://api.openai.com/v1',
    timeoutMs: modelTimeoutMs,
    reasoningEffort: env.FACTORY_MODEL_REASONING_EFFORT?.trim() || undefined,
    structuredOutput: env.FACTORY_MODEL_STRUCTURED_OUTPUT?.trim() === '1',
  };
  const manifest = {
    repository, baseCommit: null as string | null, model: model.name || null, requested: count,
    status: 'running', startedAt: new Date().toISOString(), durationMs: 0,
    resumedAssignment: resumePath,
    retriedSlot: retrySlot,
    requestedTotal: retrySlot === undefined ? count : retrySlot - 1 + count,
    priorBatch: retrySlot === undefined ? undefined : resolve(values['reuse-baseline']!),
    reusedBaseline: undefined as string | undefined,
    localCandidate: undefined as { package: string; mutation: string; evidence: string } | undefined,
    upstream: { status: 'incomplete', sha: null as string | null, detail: 'Official upstream has not been checked' },
    baseline: [] as { command: string; durationMs: number; code: number | null }[],
    tasks: [] as unknown[],
    rejections: [] as { slot: number; attempt: number; reason: string }[],
    repairs: [] as { slot: number; attempt: number; repair: number; target: string; reason: string }[],
    blockers: [] as string[],
  };
  const save = () => {
    manifest.durationMs = Date.now() - Date.parse(manifest.startedAt);
    return json(manifestPath, manifest);
  };
  console.log('Evidence directory:', runDir);

  try {
    const probes = [
      ['git', '--version'],
      ['corepack', '--version'],
      ['tar', '--version'],
      ...(values['prevalidate-only'] ? [] : [
        ['docker', 'info', '--format', '{{.OSType}}'], ['harbor', '--version'], ['docker', 'compose', 'version'],
      ]),
    ];
    const checks = await Promise.all(probes.map(([command, ...args]) => run(command, args, runDir, 20_000)));
    await json(join(runDir, 'preflight.json'), { node: process.version, commands: probes.map((command, index) => ({
      command, ...checks[index],
    })) });
    for (const [index, command] of probes.entries()) {
      const result = checks[index];
      if (result.code !== 0 || (command[0] === 'docker' && command[1] === 'info' && result.stdout.trim() !== 'linux') ||
          (command[0] === 'harbor' && !/\b0\.25\.\d+\b/.test(result.stdout + result.stderr))) {
        manifest.blockers.push(`${command.join(' ')}: ${(result.stderr || result.stdout).trim() || `exit ${result.code}`}` +
          (command[0] === 'harbor' ? ' (requires Harbor 0.25.x)' : ''));
      }
    }
    if (!model.name) manifest.blockers.push('Missing FACTORY_MODEL');
    if (!model.key) manifest.blockers.push('Missing FACTORY_MODEL_API_KEY or OPENAI_API_KEY');
    if (!Number.isInteger(modelTimeoutMs) || modelTimeoutMs < 1 || modelTimeoutMs > 2_147_483_647) {
      manifest.blockers.push('FACTORY_MODEL_TIMEOUT_MS must be an integer between 1 and 2147483647');
    }
    if (!values.zod || !values.ref) manifest.blockers.push('Provide --zod <local clone> and --ref <tag or commit>');

    const pristine = join(runDir, 'base');
    const clone = values.zod ? resolve(values.zod) : '';
    let base = '';
    let pmVersion = '';
    let sourceRoot = '';
    let baselineDir = join(runDir, 'baseline');
    let verifiedArchive: string | undefined;
    if (clone && values.ref && checks[0].code === 0) {
      try {
        await access(clone).catch(() => { throw new Error(`Zod checkout path does not exist or is unreadable: ${clone}`); });
        base = (await git(clone, 'rev-parse', '--verify', '--end-of-options', `${values.ref}^{commit}`)).trim();
        if (!/^[0-9a-f]{40}$/.test(base)) throw new Error('Git ref did not resolve to a 40-character commit SHA');
        manifest.baseCommit = base;
        await checkout(pristine, clone, base);
        const source = await Source.open(pristine);
        const pkg = JSON.parse(await readFile(join(pristine, 'package.json'), 'utf8'));
        const licensePath = ['LICENSE', 'LICENSE.md'].find(path => source.files.has(path));
        if (!licensePath || !/Permission is hereby granted, free of charge/i.test(await git(pristine, 'show', 'HEAD:' + licensePath))) {
          throw new Error('Base does not contain the expected MIT license');
        }
        const version = /^pnpm@(\d+\.\d+\.\d+)(?:\+\S+)?$/.exec(pkg.packageManager ?? '');
        if (!version || !source.files.has('pnpm-lock.yaml') || !pkg.scripts?.build) {
          throw new Error('Base must contain pnpm-lock.yaml, a pinned pnpm packageManager, and a build script');
        }
        pmVersion = version[1];
        sourceRoot = ['packages/zod/src', 'src'].find(prefix =>
          [...source.files].some(file => file.startsWith(prefix + '/') && /\.(test|spec)\.ts$/.test(file))) ?? '';
        if (!sourceRoot) throw new Error('Unknown Zod source layout');
        if (values['reuse-baseline']) {
          let evidence = resolve(values['reuse-baseline']);
          const visited = new Set<string>();
          let previous: typeof manifest;
          while (true) {
            const evidenceRuns = dirname(dirname(evidence));
            if (!isRunRoot(evidenceRuns) || !/^generation-[\w-]+[\\/]manifest\.json$/.test(relative(evidenceRuns, evidence))) {
              throw new Error('Baseline manifest must be under .factory/runs');
            }
            if (visited.has(evidence)) throw new Error('Baseline manifest contains a circular reference');
            visited.add(evidence);
            previous = JSON.parse(await readFile(evidence, 'utf8')) as typeof manifest;
            if (!verifiedArchive && previous.baseCommit === base &&
                (previous.status === 'complete' || (retrySlot !== undefined && previous.tasks?.length))) {
              const archive = join(dirname(evidence), 'base.tar');
              if (await access(archive).then(() => true, () => false)) verifiedArchive = archive;
            }
            if (!previous.reusedBaseline) break;
            evidence = resolve(previous.reusedBaseline);
          }
          baselineDir = join(dirname(evidence), 'baseline');
          if (previous.baseCommit !== base || !(previous.baseline ?? []).some(result =>
            result.command === 'corepack pnpm run build' && result.code === 0) ||
            !(previous.baseline ?? []).some(result => result.command === 'corepack pnpm exec vitest run' && result.code === 0) ||
            (await git(baselineDir, 'rev-parse', 'HEAD')).trim() !== base) {
            throw new Error('Saved baseline does not prove the build and full suite passed at the selected commit');
          }
          await access(join(baselineDir, 'node_modules', 'vitest', 'vitest.mjs'));
          manifest.reusedBaseline = evidence;
          manifest.baseline = previous.baseline;
          console.log('  Reusing verified baseline:', evidence);
        } else if (checks[1].code === 0) {
          await checkout(baselineDir, clone, base);
          const shims = join(runDir, 'shims');
          await mkdir(shims);
          const pnpmEnv = {
            COREPACK_HOME: join(out, '.factory', 'corepack'),
            npm_config_store_dir: join(out, '.factory', 'pnpm-store'),
            PATH: shims + delimiter + (env.PATH ?? ''),
          };
          const baseline: { cwd: string; args: string[] }[] = [
            { cwd: shims, args: ['enable', '--install-directory', '.', 'pnpm'] },
            { cwd: baselineDir, args: ['pnpm', '--version'] },
            { cwd: baselineDir, args: ['pnpm', 'install', '--frozen-lockfile'] },
            { cwd: baselineDir, args: ['pnpm', 'run', 'build'] },
            { cwd: baselineDir, args: ['pnpm', 'exec', 'vitest', 'run'] },
          ];
          for (const [index, { cwd, args }] of baseline.entries()) {
            console.log('  Baseline:', 'corepack', ...args);
            const result = await run('corepack', args, cwd, 900_000, pnpmEnv);
            const command = 'corepack ' + args.join(' ');
            manifest.baseline.push({ command, code: result.code, durationMs: result.durationMs });
            await json(join(runDir, `baseline-${index}.json`), { command, ...result });
            if (result.code !== 0 || (index === 1 && result.stdout.trim() !== pmVersion)) {
              throw new Error(`Baseline blocked at ${command}: ${(result.stderr || result.stdout).slice(-1500)}`);
            }
          }
        }
      } catch (error) {
        manifest.blockers.push(String(error));
      }
    }
    if (manifest.blockers.length) throw new Error(manifest.blockers.join('\n'));

    const upstreamDir = join(runDir, 'upstream');
    async function prepareUpstream() {
      await mkdir(upstreamDir);
      await git(upstreamDir, 'init', '--quiet');
      await git(upstreamDir, 'fetch', '--quiet', '--depth=1', '--no-tags', upstreamUrl, 'HEAD');
      await git(upstreamDir, 'checkout', '--quiet', '--detach', 'FETCH_HEAD');
      return (await git(upstreamDir, 'rev-parse', 'HEAD')).trim();
    }
    let resumed: Assignment | undefined;
    let resumedUpstream: string | null = null;
    if (resumePath) {
      const priorManifest = object(JSON.parse(await readFile(join(dirname(dirname(resumePath)), 'manifest.json'), 'utf8')));
      const previous = object(JSON.parse(await readFile(resumePath, 'utf8')));
      if (priorManifest.baseCommit !== base || previous.domain !== domains[(retrySlot ?? 1) - 1]) {
        throw new Error('Saved assignment does not match the selected base commit and slot');
      }
      const upstream = object(priorManifest.upstream);
      const sha = upstream.status === 'available' ? string(upstream.sha) : null;
      if (sha && !/^[0-9a-f]{40}$/.test(sha)) throw new Error('Invalid upstream commit in saved manifest');
      resumedUpstream = sha;
      if (count === 1) manifest.upstream = { status: sha ? 'available' : 'incomplete', sha, detail: 'Review evidence from the saved proposal' };
      resumed = {
        slug: string(previous.slug), title: string(previous.title), requirement: string(previous.requirement),
        apis: strings(previous.apis, 1, 10), criteria: strings(previous.criteria, 2, 8), novelty: string(previous.novelty),
        baseEvidence: strings(previous.baseEvidence, 2, 64), upstreamEvidence: strings(previous.upstreamEvidence, sha ? 1 : 0, 64),
      };
      if (!/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(resumed.slug) || resumed.slug.length > 55) throw new Error('Invalid saved proposal slug');
      console.log('  Resuming assignment:', resumePath);
    }
    if (!resumed || count > 1) {
      try {
        manifest.upstream = { status: 'available', sha: await prepareUpstream(), detail: 'Official upstream HEAD fetched for proposal review' };
      } catch (error) {
        manifest.upstream.detail = String(error);
        console.log('  Upstream validation incomplete:', manifest.upstream.detail);
      }
    }
    await save();

    const archive = join(runDir, 'base.tar');
    const accepted: Assignment[] = [];
    if (retrySlot !== undefined) {
      const prior = object(JSON.parse(await readFile(manifest.priorBatch!, 'utf8')));
      if (prior.baseCommit !== base || !Array.isArray(prior.tasks) || prior.tasks.length !== retrySlot - 1) {
        throw new Error('The prior batch must contain the accepted preceding slots for this commit');
      }
      for (const [index, entry] of prior.tasks.entries()) {
        const record = object(entry);
        const rewards = object(record.rewards);
        if (record.domain !== domains[index] || rewards.nop !== 0 || rewards.oracle !== 1 ||
            typeof rewards.mutation !== 'number' || rewards.mutation < 0 || rewards.mutation >= 1) {
          throw new Error('The prior batch is missing validated evidence for slot ' + (index + 1));
        }
        const assignmentPath = join(dirname(string(record.evidence)), 'assignment.json');
        accepted.push(JSON.parse(await readFile(assignmentPath, 'utf8')) as Assignment);
      }
      manifest.tasks.push(...prior.tasks);
    }
    const firstSlot = (retrySlot ?? 1) - 1;
    const endSlot = firstSlot + count;
    for (let slot = firstSlot; slot < endSlot; slot++) {
      const feedback: string[] = [];
      for (let attempt = 1; attempt <= attempts; attempt++) {
        const started = Date.now();
        const candidate = join(runDir, `slot-${slot + 1}-attempt-${attempt}`);
        const writerDir = join(candidate, 'assignment-writer');
        console.log(`Task ${slot + 1}/${endSlot}, attempt ${attempt}/${attempts}`);
        try {
          let assignment = slot === firstSlot ? resumed : undefined;
          if (!assignment) {
            await checkout(writerDir, clone, base);
            assignment = await propose(model, await Source.open(writerDir),
              manifest.upstream.sha ? await Source.open(upstreamDir) : undefined, domains[slot], accepted, feedback,
              env[`FACTORY_TASK_HINT_${slot + 1}`]?.trim() || (count === 1 ? env.FACTORY_TASK_HINT?.trim() : undefined));
          }
          assignment = alignAssignment(assignment);
          await json(join(candidate, 'assignment.json'), { domain: domains[slot], ...assignment });
          const taskId = `${assignment.slug}-${base.slice(0, 8)}`;
          const tasks = join(out, 'tasks');
          const published = join(tasks, taskId);
          if (await access(published).then(() => true, () => false)) throw new Error('Task already published: ' + taskId);
          const saved = slot === firstSlot && attempt === 1 && resumePath ? await savedCandidate(resumePath, taskId) : undefined;
          const clean = async (path: string) => {
            await checkout(path, clone, base);
            return Source.open(path);
          };
          let tests = (!values['regenerate-tests'] ? saved?.tests : undefined) ??
            await writeTests(model, await clean(join(candidate, 'test-writer')), assignment, sourceRoot);
          let solution = (!values['regenerate-solution'] ? saved?.solution : undefined) ??
            await writeSolution(model, await clean(join(candidate, 'solution-writer')), assignment, sourceRoot);
          if (saved && values['regenerate-mutation'] && !values['regenerate-solution']) {
            solution = await repairMutation(model, await clean(join(candidate, 'mutation-writer')), assignment,
              sourceRoot, solution, 'Generate a fresh behavioral mutation before local validation.');
          }
          let failure: CandidateFailure | undefined;
          for (let repair = 0; repair <= 3; repair++) {
            const revision = join(candidate, `revision-${repair}`);
            try {
              if (failure) {
                manifest.repairs.push({ slot: slot + 1, attempt, repair, target: failure.target, reason: failure.message });
                await save();
                console.log(`  Repair ${repair}/3 (${failure.target})`);
                try {
                  if (failure.target === 'tests') {
                    tests = await repairTests(model, await clean(join(revision, 'test-writer')), assignment, tests, failure.message);
                  } else if (failure.target === 'mutation') {
                    solution = await repairMutation(model, await clean(join(revision, 'mutation-writer')), assignment,
                      sourceRoot, solution, failure.message);
                  } else {
                    solution = await repairReference(model, await clean(join(revision, 'solution-writer')), assignment,
                      sourceRoot, solution, failure.message);
                  }
                } catch (error) {
                  if (error instanceof ModelError) throw error;
                  throw new CandidateFailure(failure.target, `Repair output: ${String(error)}\nPrevious failure: ${failure.message}`);
                }
              }
              await json(join(candidate, 'candidate.json'), { tests, solution });
              console.log(`  Local pre-validation (revision ${repair})`);
              const local = await prevalidate({ directory: join(revision, 'local'), base, pristine, baseline: baselineDir,
                sourceRoot, tests, patch: solution.patch, mutationPatch: solution.mutationPatch, apis: assignment.apis });
              await json(join(revision, 'local-results.json'), local);
              console.log('  Local rewards:', JSON.stringify(local));
              if (!await access(archive).then(() => true, () => false)) {
                if (verifiedArchive) await copyFile(verifiedArchive, archive);
                else await checked('tar', ['-cf', archive, '-C', pristine, '.'], pristine);
              }
              const stage = join(revision, 'package', taskId);
              const mutated = join(revision, 'mutation-package', taskId);
              const upstream = slot === firstSlot && resumed ? resumedUpstream : manifest.upstream.sha;
              const verifiedAssignment = alignAssignment(assignment, solution.patch);
              const input = { pristine, base, pmVersion, sourceRoot, assignment: verifiedAssignment, tests, patch: solution.patch, upstream, archive };
              await packageTask({ ...input, directory: stage });
              await packageTask({ ...input, directory: mutated, mutationPatch: solution.mutationPatch });
              manifest.localCandidate = { package: stage, mutation: mutated, evidence: revision };
              await save();
              if (values['prevalidate-only']) {
                const inventory = JSON.parse(await readFile(join(revision, 'local', 'pass_to_pass.json'), 'utf8'));
                await Promise.all([stage, mutated].map(directory => json(join(directory, 'tests/pass_to_pass.json'), inventory)));
                manifest.status = 'prevalidated';
                console.log('  Staged package:', stage);
                return;
              }
              const nop = await validate(stage, join(revision, 'nop'), 'nop').catch(async error => {
                throw await harborCandidateError(revision, 'nop', error);
              });
              const regressionInventory = { files: tests.regressions, tests: nop.regressions.map(test => [test.file, test.id]).sort() };
              await Promise.all([stage, mutated].map(directory => json(join(directory, 'tests/pass_to_pass.json'), regressionInventory)));
              const oracle = await validate(stage, join(revision, 'oracle'), 'oracle').catch(async error => {
                throw await harborCandidateError(revision, 'oracle', error);
              });
              const mutation = await validate(mutated, join(revision, 'mutation'), 'oracle', true).catch(async error => {
                throw await harborCandidateError(revision, 'mutation', error);
              });
              await mkdir(tasks, { recursive: true });
              await rename(stage, published);
              accepted.push(verifiedAssignment);
              await json(join(candidate, 'assignment.json'), { domain: domains[slot], ...verifiedAssignment });
              manifest.tasks.push({
                taskId, slot: slot + 1, path: published, domain: domains[slot], apis: verifiedAssignment.apis, retryCount: attempt - 1,
                repairCount: repair, durationMs: Date.now() - started, evidence: revision, upstreamCommit: upstream,
                testCounts: { feature: oracle.feature.length, regressions: oracle.regressions.length },
                rewards: { nop: nop.reward, oracle: oracle.reward, mutation: mutation.reward },
                runDurationsMs: { nop: nop.durationMs, oracle: oracle.durationMs, mutation: mutation.durationMs },
                mutationReason: solution.mutationReason,
                mutationDetectedBy: mutation.feature.filter(test => test.status === 'failed').map(test => test.id),
              });
              await save();
              console.log(`Published slot ${slot + 1}:`, published);
              break;
            } catch (error) {
              if (!(error instanceof CandidateFailure)) throw error;
              failure = error;
              await json(join(revision, 'failure.json'), { target: error.target, reason: error.message });
              console.error(error.message);
              if (repair === 3) throw new RepairExhausted(`Three repairs exhausted for ${error.target}: ${error.message}`);
            }
          }
          break;
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error);
          feedback.push(reason);
          manifest.rejections.push({ slot: slot + 1, attempt, reason });
          console.error('Rejected:', reason);
          await save();
          if (error instanceof HarborInfrastructureError || error instanceof ModelError ||
              values['prevalidate-only'] && !(error instanceof CandidateFailure)) throw error;
        }
      }
      if (accepted.length !== slot + 1) throw new Error(`Task ${slot + 1} exhausted ${attempts} attempts`);
    }
    manifest.status = 'complete';
  } catch (error) {
    manifest.status = 'failed';
    if (!manifest.blockers.length) manifest.blockers.push(String(error));
    throw error;
  } finally {
    await save();
    console.log('Manifest:', manifestPath);
  }
}

main().catch(error => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
