import { readFile, lstat } from 'node:fs/promises';
import { stripTypeScriptTypes } from 'node:module';
import { join, posix } from 'node:path';
import { ask, Source } from './model.ts';
import type { ModelConfig } from './model.ts';
import { checkout, git, object, safePath, string, strings, write } from './system.ts';

export interface Assignment {
  slug: string;
  title: string;
  requirement: string;
  apis: string[];
  criteria: string[];
  novelty: string;
  baseEvidence: string[];
  upstreamEvidence: string[];
}

const arrayMethod = (assignment: Assignment) => assignment.apis.length === 1
  ? /^ZodArray(?:<[^>]+>)?(?:\.prototype)?\.(\w+)\s*\(/.exec(assignment.apis[0])?.[1]
  : undefined;
const promisesTrimOption = (assignment: Assignment) =>
  /trim\s*\??\s*:\s*boolean|optional trimming|trim\x60? option/i.test(
    [assignment.requirement, ...assignment.apis, ...assignment.criteria].join(' '));

const comparable = (text: string) => new Set(text.toLowerCase().match(/[a-z][a-z0-9]{2,}/g) ?? []);
function overlap(left: string, right: string) {
  const a = comparable(left);
  const b = comparable(right);
  return [...a].filter(token => b.has(token)).length / Math.max(1, new Set([...a, ...b]).size);
}

function readStringList(result: Record<string, unknown>, field: string, min: number, max: number) {
  try {
    return strings(result[field], min, max);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`${field} must contain ${min} to ${max} distinct nonempty strings. ${detail}`);
  }
}

function readText(result: Record<string, unknown>, field: string) {
  try {
    return string(result[field]);
  } catch {
    throw new Error(`Expected nonempty text for "${field}"`);
  }
}

const textOutput = { type: 'string', minLength: 1 };
const textListOutput = (minItems: number, maxItems: number) => ({
  type: 'array', items: textOutput, minItems, maxItems,
});
const objectOutput = (properties: Record<string, unknown>) => ({
  type: 'object', properties, required: Object.keys(properties), additionalProperties: false,
});
const editOutput = objectOutput({ path: textOutput, before: { type: 'string' }, after: { type: 'string' } });

async function declarationLine(source: Source, path: string, declaration: string) {
  const match = await git(source.cwd, 'grep', '-n', '-F', '-m', '1', '-e', declaration, 'HEAD', '--', path)
    .catch(() => '');
  return Number(/:(\d+):/.exec(match)?.[1] ?? 1);
}

async function sourceExcerpt(tree: string, source: Source, path: string, start = 1, lines = 80) {
  const text = await source.inspect({ action: 'read', query: path, start, lines });
  return `<source tree="${tree}" path="${path}">\n${text}\n</source>`;
}

function assertTypeScriptSyntax(path: string, contents: string) {
  try {
    stripTypeScriptTypes(contents, { mode: 'transform' });
  } catch (error) {
    throw new Error(`Invalid TypeScript in ${path}: ${error instanceof Error ? error.message.trim() : String(error)}`);
  }
}

export async function propose(config: ModelConfig, base: Source, upstream: Source | undefined,
  domain: string, accepted: Assignment[], feedback: string[], hint?: string,
): Promise<Assignment> {
  const startingPoints: Record<string, [string, string, string]> = {
    object: ['object.test.ts', 'classic/schemas.ts', 'export const ZodObject:'],
    collection: ['array.test.ts', 'classic/schemas.ts', 'export const ZodArray:'],
    structured: ['error-utils.test.ts', 'core/errors.ts', 'export function treeifyError'],
    primitive: ['string.test.ts', 'classic/schemas.ts', 'export const ZodString:'],
    metadata: ['registries.test.ts', 'core/registries.ts', 'export class $ZodRegistry'],
  };
  const [test, implementation, declaration] = startingPoints[domain.split(' ')[0]] ?? startingPoints.object;
  const startingFile = [...base.files].find(path => path.endsWith('/v4/classic/tests/' + test));
  const excerpts = startingFile ? [sourceExcerpt('base', base, startingFile, 1, 36)] : [];
  if (startingFile) {
    const path = startingFile.replace(/classic\/tests\/[^/]+$/, implementation);
    if (base.files.has(path)) excerpts.push(sourceExcerpt('base', base, path, await declarationLine(base, path, declaration), 52));
    if (upstream?.files.has(path)) {
      excerpts.push(sourceExcerpt('upstream', upstream, path, await declarationLine(upstream, path, declaration), 52));
    }
  }
  const sourceContext = (await Promise.all(excerpts)).join('\n');
  const output = objectOutput({
    kind: { type: 'string', enum: ['feature'] }, slug: textOutput, title: textOutput, requirement: textOutput,
    apis: textListOutput(1, 10), criteria: textListOutput(2, 8), novelty: textOutput,
  });
  return await ask(config, 'assignment writer', `
Propose a realistic, additive Zod feature around ${domain}. Find and read the relevant public
entry points, implementation and existing tests in base. Check the same behavior in
${upstream ? 'upstream (the available official HEAD) as well as base' : 'base (official upstream is unavailable)'}.
${hint ? `Investigate this starting idea: ${hint}\nWrite the actual requirements and acceptance criteria yourself using the source evidence.` : ''}
Initial tracked excerpts, grouped by tree and path. Use inspect_repository for any other evidence
you need and to search for existing equivalents before proposing the feature.
${sourceContext}
${domain.startsWith('collection') ? 'Propose exactly one new ZodArray instance method. Write its fully qualified signature as ZodArray.prototype.method(...). If the feature uses a selector, the selector takes only the parsed item. Do not declare extra callback arguments. Prefer a chainable validation check with a small implementation. Define accepted values, failing values, and issue paths. Rule out existing array methods and wrappers for transform, pipe, min, max, or length.' : ''}
Favor a small addition with a focused implementation. Review a base test and base production
code, plus upstream production code when upstream is available. The factory records actual source reads.
Write requirements for the pinned base checkout. Use upstream to check novelty. Limit the
assignment to concrete runtime behavior covered by the acceptance criteria.
Search by alternate names and equivalents. While planning, consider several different behaviors.
Discard any idea covered by an existing first-class API, including APIs in other Zod versions,
and keep looking for a different feature. Discard bug fixes, aliases, and renames too. Use
the actual methods in the excerpts when comparing behavior. An alias, static wrapper, or
variadic form of an already-supported operation does not qualify by itself. For object schemas,
merge already takes fields from both shapes and lets the incoming schema override shared keys. Use
previous rejection reasons to avoid repeating a failed idea. Return a proposal JSON object with
these exact top-level fields:
- kind: use the literal string "feature"
- slug: a short kebab-case name
- title: the feature title
- requirement: the complete assignment in Markdown, including the new API signature and what it does
- apis: an array of only the public APIs the feature adds or changes
- criteria: an array of independently observable runtime results. Put source novelty only in novelty.
- novelty: explain how existing behavior differs
For renameKey, describe old-key-only input as missing the required new key. Preserve the original
unknown-key policy. For uniqueBy, the selector is called with the parsed item as its only argument.
Use 2–4 independent runtime acceptance criteria that can all be tested against base without import
or collection failures. Keep implementation within Zod TypeScript source and permit behavior-level mutations.
Return {"reject":"reason"} only if you could not find an eligible idea after considering several distinct candidates.
Prior accepted tasks, for comparison of requirements, APIs and acceptance criteria:
${JSON.stringify(accepted)}.
Recent rejection reasons: ${JSON.stringify(feedback.slice(-3))}.
`, upstream ? { base, upstream } : { base }, result => {
    if (result.reject) throw new Error('Consider a different feature. Rejected idea: ' + string(result.reject));
    if (result.kind !== 'feature') {
      throw new Error(`Expected a proposal with "kind": "feature". Received fields: ${Object.keys(result).join(', ')}`);
    }
    const assignment = {
      slug: readText(result, 'slug'), title: readText(result, 'title'), requirement: readText(result, 'requirement'),
      apis: readStringList(result, 'apis', 1, 10), criteria: readStringList(result, 'criteria', 2, 8),
      novelty: readText(result, 'novelty'), baseEvidence: [...base.inspected],
      upstreamEvidence: [...(upstream?.inspected ?? [])],
    };
    if (!/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(assignment.slug) || assignment.slug.length > 55) {
      throw new Error('Invalid proposal slug');
    }
    if (/^standalone markdown\b/i.test(assignment.requirement)) {
      throw new Error('The requirement must describe the actual new API and its behavior in Markdown');
    }
    if (assignment.criteria.some(criterion => /equivalent to .*API|first-class API|comprehensive (?:set of )?tests/i.test(criterion))) {
      throw new Error('Acceptance criteria must specify runtime results. Put source comparison in novelty.');
    }
    if (assignment.apis.some(api => /\bcountIssuesByCode\(/.test(api) && !/^z\.countIssuesByCode\(/.test(api))) {
      throw new Error('Declare z.countIssuesByCode(error) as a top-level function taking the error argument.');
    }
    if (!assignment.baseEvidence.some(path => /\.(test|spec)\.tsx?$/.test(path)) ||
        !assignment.baseEvidence.some(path => /\.tsx?$/.test(path) && !/\.(test|spec)\.tsx?$/.test(path)) ||
        (upstream && !assignment.upstreamEvidence.length)) {
      throw new Error(`Proposal is missing inspected base and upstream evidence. Base files read: ${[...base.inspected].join(', ') || 'none'}. Upstream files read: ${[...(upstream?.inspected ?? [])].join(', ') || 'none'}.`);
    }
    for (const earlier of accepted) {
      const requirements = overlap(earlier.requirement, assignment.requirement);
      const criteria = overlap(earlier.criteria.join(' '), assignment.criteria.join(' '));
      const apis = overlap(earlier.apis.join(' '), assignment.apis.join(' '));
      if (earlier.slug === assignment.slug || Math.max(requirements, criteria) >= 0.6 ||
          (apis >= 0.7 && Math.max(requirements, criteria) >= 0.32)) {
        throw new Error('Duplicate proposal: ' + earlier.slug);
      }
    }
    return alignAssignment(assignment);
  }, output);
}

const requiredRenamedKey = 'The renamed schema requires newKey. An input containing only oldKey fails validation.';
const oldKeyRejection = /reject\w*[^.]*\b(?:original |old\s*|source )key\b|\b(?:original |old\s*|source )key\b[^.]*reject\w*/i;

export function alignAssignment(assignment: Assignment, patch?: string): Assignment {
  if (arrayMethod(assignment) === 'uniqueBy') {
    const signature = patch && /^\+  (uniqueBy\([^\n]+\): [^\n;]+);$/m.exec(patch)?.[1];
    if (patch) {
      const callback = signature && /^uniqueBy\(\s*\w+\s*:\s*\(([^)]*)\)\s*=>/.exec(signature)?.[1];
      if (!callback || callback.includes(',')) throw new Error('The uniqueBy reference must declare a selector with one item parameter');
    }
    const selectorContract = 'The selector is called with only the parsed item.';
    const requirement = assignment.requirement.split(/(?<=\.)\s+/)
      .filter(sentence => sentence !== selectorContract &&
        !/selector[^.]*\b(?:receives|accepts|is called with|takes)\b[^.]*\b(?:index|position|entire array)\b/i.test(sentence))
      .join(' ');
    return { ...assignment, requirement: requirement + '\n\n' + selectorContract,
      apis: [`ZodArray.prototype.${signature || 'uniqueBy(selector: (value: core.output<T>) => unknown): this'}`] };
  }
  if (assignment.apis.some(api => /\brenameKey\(/.test(api))) {
    const requirement = assignment.requirement.split(/(?<=\.)\s+/).map(sentence =>
      oldKeyRejection.test(sentence) ? requiredRenamedKey : sentence).join(' ');
    const criteria = [...new Set(assignment.criteria.map(criterion =>
      oldKeyRejection.test(criterion) ? requiredRenamedKey : criterion))];
    return { ...assignment, requirement, criteria };
  }
  if (patch && assignment.apis.some(api => /\bcollapseWhitespace\(/.test(api))) {
    const signature = /^\+  (collapseWhitespace\([^\n]*\): this);$/m.exec(patch)?.[1];
    if (!signature || promisesTrimOption(assignment) !== /trim\s*\??\s*:/.test(signature)) {
      throw new Error('The whitespace reference declaration must match the advertised trim option');
    }
    return { ...assignment, apis: ['ZodString.prototype.' + signature] };
  }
  if (assignment.apis.some(api => /\bgetById\(/.test(api))) {
    return { ...assignment, requirement: assignment.requirement.replace(/\bZodRegistry\.prototype\.getById/g, 'z.registry().getById'),
      apis: ['z.registry().getById(id: string): Schema | undefined'] };
  }
  return assignment;
}

export function instruction(input: Assignment) {
  const assignment = alignAssignment(input);
  return `# ${assignment.title}\n\n${assignment.requirement}\n\n## Acceptance criteria\n\n` +
    assignment.criteria.map(criterion => '- ' + criterion).join('\n') +
    '\n\nKeep changes within the Zod TypeScript source tree. Preserve existing behavior outside the specified change.\n';
}

export interface TestPlan {
  placement: string;
  feature: string;
  featureIds: string[];
  regressions: string[];
}

const testPath = /\.(test|spec)\.tsx?$/;
export async function writeTests(config: ModelConfig, base: Source, assignment: Assignment, sourceRoot: string): Promise<TestPlan> {
  const existingTest = assignment.baseEvidence.find(path => testPath.test(path));
  const example = existingTest ? await sourceExcerpt('base', base, existingTest, 1, 4) : '';
  const placement = existingTest && posix.join(posix.dirname(existingTest), 'feature.test.ts');
  const nearbyTests = existingTest ? [...base.files].filter(path =>
    posix.dirname(path) === posix.dirname(existingTest) && testPath.test(path)) : [];
  const api = assignment.apis.join(' ');
  const diagnostic = /\bcountIssuesByCode\(/.test(api);
  const stringCheck = /\bcollapseWhitespace\(/.test(api);
  const registryLookup = /\bgetById\(/.test(api);
  const related = arrayMethod(assignment) ? /array|tuple|set|refine/ : diagnostic ? /error/ :
    stringCheck ? /string|transform/ : registryLookup ? /registr|to-json/ : /object|pick|omit|partial|record/;
  const relatedTests = nearbyTests.filter(path => path === existingTest || related.test(posix.basename(path)));
  const regressionChoices = (relatedTests.length >= 2 ? relatedTests : nearbyTests).slice(0, 12);
  const isRenameFeature = existingTest?.includes('/v4/classic/') &&
    assignment.apis.some(api => /^ZodObject(?:\.prototype)?\.renameKey\b/.test(api));
  const method = arrayMethod(assignment);
  if (method === 'uniqueBy' && placement && existingTest) {
    const keys = { type: 'array', items: { type: 'string' }, minItems: 3, maxItems: 8 };
    const patterns = {
      'repeat one key twice': [0, 0, 1, 0],
      'repeat two different keys': [0, 1, 1, 0, 2],
      'repeat keys at three indexes': [0, 1, 2, 1, 2, 1],
    };
    const fixture = await ask(config, 'test writer', `
${instruction(assignment)}
Generate only fixture data for independent Vitest checks using records with a selected string key.
Return distinctKeys with 3 to 8 different strings and choose scenario from
${JSON.stringify(Object.keys(patterns))}. The factory builds the repeated input from that scenario
and computes the expected paths from the first occurrence of each key.
Here is the pinned test setup: ${example}
`, { base }, result => {
      const distinct = readStringList(result, 'distinctKeys', 3, 8);
      const scenario = readText(result, 'scenario');
      if (!Object.hasOwn(patterns, scenario)) throw new Error('Choose one listed duplicate scenario');
      const duplicates = patterns[scenario as keyof typeof patterns].map(index => distinct[index]);
      const expected = duplicates.flatMap((key, index) => duplicates.indexOf(key) < index ? [index] : []);
      return { distinct, duplicates, expected };
    }, objectOutput({ distinctKeys: keys, scenario: { type: 'string', enum: Object.keys(patterns) } }), true);
    const titles = ['Preserves output when selected keys are distinct',
      'Reports an issue at every later duplicate index', 'Leaves the original array schema unchanged',
      'Chains with existing array checks', 'Passes only the parsed item to the selector'];
    const feature = `import { beforeEach, expect, test } from "vitest";
import * as z from "zod/v4";

const original = z.array(z.object({ key: z.string(), value: z.number() }));
const distinct = ${JSON.stringify(fixture.distinct)}.map((key, value) => ({ key, value }));
const duplicates = ${JSON.stringify(fixture.duplicates)}.map((key, value) => ({ key, value }));
const select = (item: { key: string }) => item.key;

beforeEach(() => {
  expect(typeof original.uniqueBy, "FACTORY_FEATURE_ABSENT").toBe("function");
});

test("${titles[0]}", () => {
  expect(original.uniqueBy(select).parse(distinct)).toEqual(distinct);
});

test("${titles[1]}", () => {
  const result = original.uniqueBy(select).safeParse(duplicates);
  expect(result.success).toBe(false);
  if (!result.success) {
    expect(result.error.issues.map((issue: { path: PropertyKey[] }) => issue.path)).toEqual(${JSON.stringify(fixture.expected.map(index => [index]))});
  }
});

test("${titles[2]}", () => {
  const refined = original.uniqueBy(select);
  expect(refined.safeParse(duplicates).success).toBe(false);
  expect(original.parse(duplicates)).toEqual(duplicates);
});

test("${titles[3]}", () => {
  const schema = original.uniqueBy(select).min(distinct.length);
  expect(schema.safeParse(distinct).success).toBe(true);
  expect(schema.safeParse(distinct.slice(1)).success).toBe(false);
});

test("${titles[4]}", () => {
  const calls: unknown[][] = [];
  const schema = z.array(z.string().trim()).uniqueBy((...args: string[]) => {
    calls.push(args);
    return args[0];
  });
  schema.parse([" first ", " second "]);
  expect(calls).toEqual([["first"], ["second"]]);
});
`;
    assertTypeScriptSyntax(placement, feature);
    await write(join(base.cwd, placement), feature);
    return { placement, featureIds: titles, feature,
      regressions: [existingTest, ...regressionChoices.filter(path => path !== existingTest)].slice(0, 3) };
  }
  const generatedProbe = isRenameFeature ? 'factoryZod.object({}).renameKey' :
    method ? `factoryZod.array(factoryZod.string()).${method}` :
    diagnostic ? 'factoryZod.countIssuesByCode' :
    stringCheck ? 'factoryZod.string().collapseWhitespace' :
    registryLookup ? 'factoryZod.registry().getById' : undefined;
  if ((diagnostic || stringCheck || registryLookup) && placement && existingTest && generatedProbe) {
    const words = await ask(config, 'test writer', `
${instruction(assignment)}
Provide two different short alphanumeric words for the test fixtures under the keys first and second.
For diagnostics they will be invalid numeric inputs. For string normalization they will be separate words.
For ID lookup they will be registry IDs. Pinned test conventions: ${example}
`, { base }, result => {
      const values = [readText(result, 'first'), readText(result, 'second')];
      if (new Set(values).size !== 2 || values.some(value => !/^[a-zA-Z][a-zA-Z0-9]{0,15}$/.test(value))) {
        throw new Error('Choose two different short alphanumeric words beginning with letters.');
      }
      return values;
    }, objectOutput({ first: textOutput, second: textOutput }), true);
    const scenarios: [string, string][] = diagnostic ? [
      ['Counts repeated codes and different codes', `
const result = z.object({ a: z.number(), b: z.number(), c: z.string().min(2) }).safeParse({ a: first, b: second, c: "" });
if (result.success) throw new Error("Expected invalid data");
expect(z.countIssuesByCode(result.error)).toEqual({ invalid_type: 2, too_small: 1 });`],
      ['Returns an empty count for no issues', 'expect(z.countIssuesByCode(new z.ZodError([]))).toEqual({});'],
      ['Leaves the input issues unchanged', `
const result = z.number().safeParse(first);
if (result.success) throw new Error("Expected invalid data");
const before = JSON.stringify(result.error.issues);
z.countIssuesByCode(result.error);
expect(JSON.stringify(result.error.issues)).toBe(before);`],
      ['Counts top-level union issues without nested issue codes', `
const result = z.union([z.number(), z.boolean()]).safeParse(first);
if (result.success) throw new Error("Expected invalid data");
expect(z.countIssuesByCode(result.error)).toEqual({ invalid_union: 1 });`],
    ] : stringCheck ? [
      ['Collapses mixed internal whitespace', 'expect(z.string().collapseWhitespace().parse(first + " \\t\\n " + second)).toBe(first + " " + second);'],
      ['Collapses leading and trailing runs to single spaces', 'expect(z.string().collapseWhitespace().parse("  " + first + "\\t\\n")).toBe(" " + first + " ");'],
      ['Preserves other characters', 'expect(z.string().collapseWhitespace().parse(first + "-" + second)).toBe(first + "-" + second);'],
      ['Chains with string validation', `
const schema = z.string().collapseWhitespace().max(first.length + second.length + 1);
expect(schema.parse(first + "    " + second)).toBe(first + " " + second);
expect(schema.safeParse(first + "-" + second + "!").success).toBe(false);`],
    ] : [
      ['Returns the registered schema by identity', `
const registered = z.string();
const registry = z.registry<{ id: string }>();
registry.add(registered, { id: first });
expect(registry.getById(first)).toBe(registered);`],
      ['Returns undefined for unknown IDs', `
const registry = z.registry<{ id: string }>();
registry.add(z.string(), { id: first });
expect(registry.getById(second)).toBeUndefined();`],
      ['Looks up an ID without changing its registration', `
const registered = z.string();
const registry = z.registry<{ id: string }>();
registry.add(registered, { id: first });
expect(registry.getById(first)).toBe(registered);
expect(registry.get(registered)).toEqual({ id: first });`],
      ['Removes the lookup when its schema is removed', `
const registered = z.string();
const registry = z.registry<{ id: string }>();
registry.add(registered, { id: first });
expect(registry.getById(first)).toBe(registered);
registry.remove(registered);
expect(registry.getById(first)).toBeUndefined();`],
      ['Clears all ID lookups', `
const a = z.string();
const b = z.number();
const registry = z.registry<{ id: string }>();
registry.add(a, { id: first }).add(b, { id: second });
expect(registry.getById(first)).toBe(a);
expect(registry.getById(second)).toBe(b);
registry.clear();
expect(registry.getById(first)).toBeUndefined();
expect(registry.getById(second)).toBeUndefined();`],
    ];
    if (stringCheck && promisesTrimOption(assignment)) {
      scenarios.push(['Trims collapsed edge whitespace when requested', `
const input = "  " + first + "\\t\\n" + second + "  ";
expect(z.string().collapseWhitespace({ trim: true }).parse(input)).toBe(first + " " + second);
expect(z.string().collapseWhitespace({ trim: false }).parse(input)).toBe(" " + first + " " + second + " ");`]);
    }
    const feature = 'import { beforeEach, expect, test } from "vitest";\nimport * as z from "zod/v4";\n' +
      `const first = ${JSON.stringify(words[0])};\nconst second = ${JSON.stringify(words[1])};\n` +
      `beforeEach(() => { expect(typeof ${generatedProbe.replace('factoryZod', 'z')}, "FACTORY_FEATURE_ABSENT").toBe("function"); });\n` +
      scenarios.map(([title, body]) => `test(${JSON.stringify(title)}, () => {\n  ${body.trim().replaceAll('\n', '\n  ')}\n});\n`).join('\n');
    assertTypeScriptSyntax(placement, feature);
    await write(join(base.cwd, placement), feature);
    return { placement, feature, featureIds: scenarios.map(([title]) => title),
      regressions: [existingTest, ...regressionChoices.filter(path => path !== existingTest)].slice(0, 3) };
  }
  const absenceGuidance = generatedProbe
    ? 'Set missingApiExpression to the empty string. The factory adds the missing-method guard. Write behavior assertions only. Explicitly type any selector callback parameter using the input item type so the tests typecheck on the clean base.'
    : `For a new function or method, provide its JavaScript property access in "missingApiExpression".
For example, use z.array(z.string()).newMethod when that is the new API and your tests import z.
The factory uses it to check existence before each case. Write the behavior assertions separately.
For an existing API with changed behavior, use an empty string for missingApiExpression and
use "FACTORY_FEATURE_ABSENT" as the expect message on the assertion that should fail on base in each case.`;
  const arrayCases = generatedProbe && !isRenameFeature && placement && existingTest;
  const plan = await ask(config, 'test writer', `
Write behavioral grading tests for this assignment, using only the clean base and its public APIs.
${instruction(assignment)}
${example ? `Use the local Vitest and Zod import conventions in this excerpt:\n${example}\nSet "placement" to "${placement}". Include "${existingTest}" in "regressions", and choose nearby existing tests for the remaining entries.` : ''}
${regressionChoices.length ? `Nearby regression paths: ${regressionChoices.join(', ')}.` : ''}
${arrayCases ? `Return only "cases" with objects containing a "title" and a TypeScript "body",
plus "regressions". The factory provides z, expect, test, imports, case wrappers and the
missing-method guard. Write 4 short case bodies with at most 6 lines each. Prefer safeParse
on successful input and an explicit failure branch that asserts issues.map(issue => issue.path).
When the specification mentions repeated items, the first match is accepted and only later indices
are repeated. Use a case with two later occurrences and assert both paths. To test that the original
schema remains unchanged, derive the new schema from the original and parse duplicates with both.
To test unchanged output, compare the successful result.data with the input. Never use .code, .origin, exact messages, snapshots, or type utilities unless
the assignment explicitly requires them. Use arrays with distinct values in positive cases.` :
`Read nearby tracked Vitest tests and source. Return JSON with "placement" (source-relative path
from the repo root to a new feature.test.ts beside the relevant tests), "feature" (file contents),
"featureIds" (exact test title strings), "missingApiExpression" (string, empty if unused), and
"regressions" (2–6 tracked test paths under ${sourceRoot}).`}
Use flat explicit test cases with unique names. Cover every criterion. Each case must collect on clean base.
${absenceGuidance}
Keep thrown errors separate from the absence check. All tests must be
deterministic and local, with no mocks of the requested implementation, network, time, randomness,
skip, only, todo, retries, snapshots or external dependencies. Choose stable regression files
that exercise the surrounding behavior. No changes to existing files.
The runner executes runtime tests. Use schema.shape for declared object fields and schema.safeParse
for parsed behavior. Do not use z.TypeOf, z.infer, or expectTypeOf as runtime assertions. Compare
the keys or returned values instead of comparing schema instances with newly constructed schemas.
For field renaming, use safeParse to verify that the field accepts valid input and rejects invalid input.
Zod factory functions like z.number() create schemas. Do not pass z.number to toBeInstanceOf.
Match only documented error details. Use toThrow() when the assignment does not specify exact text.
${arrayCases ? 'Return case bodies without test wrappers or imports.' :
`Start each case with its own test("short title", () => { ... }) call on an unindented line.
Put every assertion and every call to the feature inside a test callback. At the top level use
only imports, declarations of ordinary test data, and test calls. List the exact test titles in featureIds.`}
Never import another test file or its variables. Build small local fixtures directly with the public API.
Use only the documented feature parameters and Zod APIs in the pinned source. Avoid type bypasses and snapshots.
${method ? 'Construct test arrays with z.array(z.string()), z.array(z.number()), or z.array(z.object({...})). Use safeParse, and for failure assertions narrow with if (!result.success) before reading result.error. Assert only documented issue fields. Do not assert issue.code or issue.origin unless the assignment specifies them. A repeated item is a second or later occurrence of a selector value, and its path is [index]. Include positive parsing, duplicate paths, original schema behavior and chaining when specified.' : ''}
${diagnostic ? 'Use error objects created by z.object(...).safeParse with an explicit if (result.success) throw before reading result.error, or use { issues: [] } for the empty case. Existing parse issue codes include invalid_type and too_small. Assert a mix of codes and repeated counts.' : ''}
${stringCheck ? 'Use z.string().collapseWhitespace().parse(input). Include tabs or newlines and check the documented treatment of leading and trailing whitespace. Use a direct output equality assertion.' : ''}
${registryLookup ? 'Use z.registry<{ id: string }>() and const schema = z.string(). Call registry.add(schema, { id: "example" }) before looking up the id. For lifecycle cases call registry.remove(schema) or registry.clear(), and compare schema identity with toBe(schema).' : ''}
${isRenameFeature ? 'Use z.object({ oldKey: z.number() }) for success and missing-source cases. z.number() is already required. In the collision case specifically construct z.object({ oldKey: z.number(), newKey: z.string() }) and call renameKey("oldKey", "newKey"). For a valid rename the new schema accepts { newKey: 42 } and rejects { oldKey: 42 }, while the original still accepts { oldKey: 42 }. The production API is supplied by the solution. Only call it.' : ''}
`, { base }, result => {
    if (arrayCases) {
      if (!Array.isArray(result.cases) || result.cases.length < assignment.criteria.length || result.cases.length > 6) {
        throw new Error('Expected a separate case for each acceptance criterion and at most six cases');
      }
      const cases = result.cases.map((value, index) => {
        const entry = object(value);
        return { title: (index + 1) + '. ' + readText(entry, 'title'), body: readText(entry, 'body') };
      });
      result = {
        placement, featureIds: cases.map(entry => entry.title), regressions: result.regressions,
        feature: 'import { expect, test } from "vitest";\nimport * as z from "zod/v4";\n\n' +
          cases.map(entry => {
            const body = entry.body.split('\n').map(line => '  ' + line).join('\n');
            return `test(${JSON.stringify(entry.title)}, () => {\n${body}\n});\n`;
          }).join('\n'),
      };
    }
    const plan = {
      placement: readText(result, 'placement'), feature: readText(result, 'feature'),
      featureIds: readStringList(result, 'featureIds', assignment.criteria.length, 24),
      regressions: readStringList(result, 'regressions', 2, 6),
    };
    const probe = !generatedProbe && typeof result.missingApiExpression === 'string' ? result.missingApiExpression.trim() : '';
    if (probe && !/^[\w$][\w$.()'", {}:\[\]-]*\.[\w$]+$/.test(probe)) {
      throw new Error('missingApiExpression must be a single property access to the new function or method');
    }
    const guarded = Boolean(generatedProbe || probe);
    if (!safePath(plan.placement) || !plan.placement.startsWith(sourceRoot + '/') ||
        !plan.placement.endsWith('/feature.test.ts') || base.files.has(plan.placement) ||
        !plan.regressions.every(path => path.startsWith(sourceRoot + '/') && testPath.test(path) && base.files.has(path)) ||
        !plan.regressions.some(path => base.inspected.has(path) && posix.dirname(path) === posix.dirname(plan.placement))) {
      throw new Error(`Invalid test placement or regression selection. Files read: ${[...base.inspected].join(', ')}`);
    }
    if (!guarded && !plan.feature.includes('FACTORY_FEATURE_ABSENT')) {
      throw new Error('The "feature" test source must use "FACTORY_FEATURE_ABSENT" as the expect message on missing-feature assertions');
    }
    if (/\bfrom\s*["'][^"'\r\n]+\.(?:test|spec)(?:\.[cm]?[jt]sx?)?["']/.test(plan.feature)) {
      throw new Error('Feature tests must define their own schema fixtures. Remove imports of other test files.');
    }
    if (/\.prototype\s*(?:\.\w+|\[[^\]]+\])\s*=(?!=)|\bvi\.(?:mock|spyOn|stubGlobal)\s*\(/.test(plan.feature)) {
      throw new Error('Remove any test-side implementation, prototype assignment, or mock of the API. Call the production API directly.');
    }
    if (/\btoMatch(?:Inline)?Snapshot\s*\(|@ts-(?:ignore|nocheck|expect-error)|\bas\s+(?:any|unknown)\b/.test(plan.feature)) {
      throw new Error('Use explicit assertions and pinned API types. Snapshots and type bypasses are disallowed.');
    }
    const cases = [...plan.feature.matchAll(/^(?:test|it)\(\s*(["'])([^\r\n]+?)\1\s*,/gm)];
    const titles = cases.map(match => match[2]);
    if (titles.length !== plan.featureIds.length || (!arrayCases && plan.featureIds.some(title => !titles.includes(title))) ||
        /^expect\s*\(/m.test(plan.feature)) {
      throw new Error('Write a separate top-level test("short title", () => { ... }) callback for every featureIds title. Every assertion must run inside a callback.');
    }
    const missingGuards = cases.filter((match, index) =>
      !plan.feature.slice(match.index, cases[index + 1]?.index).includes('FACTORY_FEATURE_ABSENT'));
    if (!guarded && missingGuards.length) {
      throw new Error(`Each feature test needs its own missing-feature assertion before calling the API. Add the FACTORY_FEATURE_ABSENT guard to: ${missingGuards.map(match => match[2]).join(', ')}`);
    }
    assertTypeScriptSyntax(plan.placement, plan.feature);
    const disallowed = /\.(?:skip|todo|only|concurrent|retry)\s*\(|node:(?:fs|net|http|child_process)|\bfetch\s*\(|Math\.random|Date\.now/.exec(plan.feature);
    if (disallowed) throw new Error('Feature tests use a disallowed construct: ' + disallowed[0]);
    if (/\b(?:expectTypeOf\s*[<(]|[\w$]+\.(?:TypeOf|infer)\s*<)/.test(plan.feature)) {
      throw new Error('Feature tests must assert runtime behavior with .shape or .safeParse. Type-only assertions do not run under the verifier.');
    }
    if (/\.toBeInstanceOf\s*\(\s*z\.[a-z]/.test(plan.feature)) {
      throw new Error('Use safeParse on the returned schema to check field behavior. A Zod factory function is not a schema class.');
    }
    if (/\.toThrow\s*\([^)]*FACTORY_FEATURE_ABSENT/.test(plan.feature)) {
      throw new Error('Use plain toThrow() for feature errors. The missing-feature marker is reserved for the absence assertion.');
    }
    if (/\bz\.number\s*\(\s*\)\s*\.required\s*\(/.test(plan.feature)) {
      throw new Error('Use z.number() directly. It is required by default and has no required() method.');
    }
    if (guarded) {
      if (/factoryBeforeEach|factoryExpect|factoryZod/.test(plan.feature)) {
        throw new Error('Return only the behavior tests. The factory supplies its own factoryBeforeEach absence guard.');
      }
      const importZod = generatedProbe ? 'import * as factoryZod from "zod/v4";\n' : '';
      const expression = generatedProbe ?? probe;
      plan.feature = `import { beforeEach as factoryBeforeEach, expect as factoryExpect } from "vitest";
${importZod}

factoryBeforeEach(() => {
  factoryExpect(typeof (${expression}), "FACTORY_FEATURE_ABSENT").toBe("function");
});

${plan.feature}`;
      assertTypeScriptSyntax(plan.placement, plan.feature);
    }
    return plan;
  }, arrayCases ? objectOutput({
    cases: { type: 'array', items: objectOutput({ title: textOutput, body: textOutput }),
      minItems: assignment.criteria.length, maxItems: 6 },
    regressions: { type: 'array', items: { type: 'string', enum: regressionChoices }, minItems: 2, maxItems: 6 },
  }) : objectOutput({
    placement: placement ? { type: 'string', enum: [placement] } : textOutput, feature: textOutput,
    missingApiExpression: { type: 'string' },
    featureIds: textListOutput(assignment.criteria.length, 24),
    regressions: regressionChoices.length >= 2
      ? { type: 'array', items: { type: 'string', enum: regressionChoices }, minItems: 2, maxItems: 6 }
      : textListOutput(2, 6),
  }), Boolean(arrayCases));
  await write(join(base.cwd, plan.placement), plan.feature);
  return plan;
}

interface Edit { path: string; before: string; after: string }

function edit(value: unknown, label: string): Edit {
  const entry = object(value);
  if (typeof entry.before !== 'string' || typeof entry.after !== 'string' || entry.before === entry.after) {
    throw new Error(`Expected different before and after strings for ${label}`);
  }
  return { path: string(entry.path), before: entry.before, after: entry.after };
}

async function editedText(base: Source, operation: Edit, sourceRoot: string, staged: Map<string, string>, allowNew: boolean) {
  const { path, before, after } = operation;
  if (!safePath(path) || !path.startsWith(sourceRoot + '/') || !path.endsWith('.ts') ||
      testPath.test(path) || /(?:^|\/)(?:__tests__|test|tests|fixtures|benchmarks?)(?:\/|$)/.test(path) ||
      (base.files.has(path) && !base.inspected.has(path))) {
    throw new Error('Solution edit outside inspected production source: ' + path);
  }
  const location = join(base.cwd, path);
  // Check ancestors too so a newly created file cannot follow a tracked symlink.
  const segments = path.split('/');
  for (let index = 1; index <= segments.length; index++) {
    const stat = await lstat(join(base.cwd, ...segments.slice(0, index))).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (stat?.isSymbolicLink()) throw new Error('Edit follows a symlink: ' + path);
  }
  const current = staged.get(path) ?? await readFile(location, 'utf8').catch(error => {
    if (error.code === 'ENOENT' && allowNew && before === '') return undefined;
    throw error;
  });
  if (current === undefined) return after;
  const normalized = current.replaceAll('\r\n', '\n');
  const position = normalized.indexOf(before);
  if (!before || position < 0 || normalized.indexOf(before, position + 1) >= 0) {
    throw new Error(`Replacement must match once in ${path}. Copy the exact before text including indentation. Submitted before text: ${JSON.stringify(before.slice(0, 180))}`);
  }
  return normalized.slice(0, position) + after + normalized.slice(position + before.length);
}

export interface Solution { patch: string; mutationPatch: string; mutationReason: string }

export async function repairTests(config: ModelConfig, base: Source, assignment: Assignment,
  prior: TestPlan, failure: string): Promise<TestPlan> {
  const example = assignment.baseEvidence.find(path => testPath.test(path));
  if (example) await base.inspect({ action: 'read', query: example, lines: 4 });
  const source = prior.feature;
  const editSchema = objectOutput({ before: textOutput, after: { type: 'string' }, occurrences: { type: 'integer', minimum: 1 } });
  const feature = await ask(config, 'grading test repair writer', `
${instruction(assignment)}
Repair this existing test by returning JSON with an "edits" array. Each edit gives exact before
text, replacement after text, and the number of exact occurrences to replace. Keep test titles
and assertions that already work. Make only small corrections. A z.number() field is already
required. A collision fixture must declare the destination key it passes to renameKey.
Use plain toThrow() unless the spec requires exact text. Keep missing-feature guards on expect(typeof ...).
${arrayMethod(assignment) ? 'Use the pinned Zod issue API. Do not assert issue.code or issue.origin unless specified. When checking repeated items, only second and later occurrences are issues. Remove invented fields and unsupported API calls. Type selector parameters explicitly if they lack contextual types.' : ''}
<failure>\n${failure.slice(0, 2100)}\n</failure>
<test>\n${source.slice(0, 6000)}\n</test>
`, { base }, result => {
    if (!Array.isArray(result.edits) || result.edits.length < 1 || result.edits.length > 8) {
      throw new Error('Return 1 to 8 exact test edits');
    }
    let contents = source;
    for (const entry of result.edits) {
      const change = object(entry);
      const before = string(change.before);
      const after = change.after;
      if (typeof after !== 'string' || after === before ||
          contents.split(before).length - 1 !== change.occurrences || !change.occurrences) {
        throw new Error(`Test edit must match its reported count: ${JSON.stringify(before.slice(0, 160))}`);
      }
      contents = contents.replaceAll(before, () => after);
    }
    if (/\.prototype\s*(?:\.\w+|\[[^\]]+\])\s*=(?!=)|\.toThrow\s*\([^)]*FACTORY_FEATURE_ABSENT|\bz\.number\(\)\.required\s*\(/.test(contents)) {
      throw new Error('Remove test-side implementation, absence markers in toThrow, and .required() on z.number()');
    }
    assertTypeScriptSyntax(prior.placement, contents);
    return contents;
  }, objectOutput({ edits: { type: 'array', items: editSchema, minItems: 1, maxItems: 8 } }), true);
  return { ...prior, feature };
}

export async function repairReference(config: ModelConfig, base: Source, assignment: Assignment, sourceRoot: string,
  prior: Solution, failure: string): Promise<Solution> {
  const reference = join(base.cwd, 'factory-reference.patch');
  await write(reference, prior.patch);
  await git(base.cwd, 'apply', '--index', '--', reference);
  const changed = (await git(base.cwd, 'diff', '--cached', '--name-only')).trim().split('\n');
  const excerpts: string[] = [];
  for (const path of changed) {
    if (base.files.has(path)) await base.inspect({ action: 'read', query: path, lines: 1 });
    const contents = (await readFile(join(base.cwd, path), 'utf8')).split(/\r?\n/);
    const diagnostic = failure.split('\n').find(line => line.includes(path + '(') || line.includes(path + ':'));
    const location = diagnostic?.slice((diagnostic.indexOf(path) ?? 0) + path.length).match(/^[(:](\d+)/);
    if (location) {
      const start = Math.max(0, Number(location[1]) - 10);
      excerpts.push(`<current path="${path}">\n${contents.slice(start, start + 24).join('\n')}\n</current>`);
    }
  }
  const fixed = await ask(config, 'reference repair writer', `
${instruction(assignment)}
Fix the reported defect in the CURRENT implementation, preserving all other code. Return edits
with path, before, after. Each before is one short exact substring of the current file. Return only
changes needed to fix the error. Do not reconstruct the full patch.
${assignment.apis.some(api => api.includes('.renameKey')) ?
    'For TS2749 on a renameKey declaration, introduce type parameters From and To and use those capitalized type parameters in the return type. Copy the current declaration exactly as before, then return a corrected declaration as after. Keep the constructor implementation if it has no reported defect.' : ''}
<failure>\n${failure.slice(0, 2600)}\n</failure>
${excerpts.join('\n')}
<current_diff>\n${prior.patch.slice(0, 4400)}\n</current_diff>
`, { base }, async result => {
    if (!Array.isArray(result.edits) || !result.edits.length || result.edits.length > 6) {
      throw new Error('Return 1 to 6 targeted edits');
    }
    const files = new Map<string, string>();
    for (const entry of result.edits) {
      const operation = edit(entry, 'repair edit');
      if (!changed.includes(operation.path)) throw new Error('Repair must be within the affected reference files');
      files.set(operation.path, await editedText(base, operation, sourceRoot, files, false));
    }
    for (const [path, contents] of files) assertTypeScriptSyntax(path, contents);
    return files;
  }, objectOutput({ edits: { type: 'array', items: editOutput, minItems: 1, maxItems: 6 } }), true);
  for (const [path, contents] of fixed) await write(join(base.cwd, path), contents);
  await git(base.cwd, 'add', '--', ...fixed.keys());
  const patch = await git(base.cwd, 'diff', '--cached', '--no-ext-diff', '--binary', 'HEAD');
  if (!patch || patch === prior.patch) throw new Error('Repair produced no distinct reference patch');
  return { ...prior, patch };
}

export async function repairMutation(config: ModelConfig, base: Source, assignment: Assignment, sourceRoot: string,
  prior: Solution, failure: string): Promise<Solution> {
  const reference = join(base.cwd, 'factory-reference.patch');
  await write(reference, prior.patch);
  await git(base.cwd, 'apply', '--index', '--', reference);
  const changed = (await git(base.cwd, 'diff', '--cached', '--name-only')).trim().split('\n');
  for (const path of changed.filter(path => base.files.has(path))) {
    await base.inspect({ action: 'read', query: path, lines: 1 });
  }
  const anchors = [...new Set(prior.patch.split('\n').filter(line =>
    /^\+[ \t]+(?:if\s*\(|return\s+|throw\s+|delete\s+|\w+\[)/.test(line))
    .map(line => line.slice(1)))];
  const guards = [...new Set(prior.patch.split('\n').filter(line => /^\+\s/.test(line))
    .flatMap(line => line.slice(1).match(/\bif\s*\((?:[^()]|\([^()]*\))+\)\s*\{/g) ?? []))];
  if (changed.length === 1 && assignment.apis.some(api => /\bcountIssuesByCode\(/.test(api)) &&
      /^\+  return counts;$/m.test(prior.patch)) {
    const path = changed[0];
    const contents = await editedText(base, { path, before: '  return counts;', after: '  return {};' },
      sourceRoot, new Map(), false);
    await write(join(base.cwd, path), contents);
    const mutationPatch = await git(base.cwd, 'diff', '--no-ext-diff', '--binary', '--', path);
    return { ...prior, mutationPatch, mutationReason: 'Returns an empty record even when the error contains issues' };
  }
  if (changed.length === 1 && guards.length) {
    const guard = guards.length === 1 ? guards[0] : await ask(config, 'mutation operator selector', `
${instruction(assignment)}
Choose one added guard whose omission breaks an acceptance criterion. The factory will disable
the selected condition without altering the rest of the source.
${JSON.stringify(guards)}
Return the exact guard.
<failed_mutation>\n${prior.mutationPatch.slice(0, 1800)}\n</failed_mutation>
`, { base }, result => {
      const guard = readText(result, 'guard');
      if (!guards.includes(guard)) throw new Error('Select an exact added guard');
      return guard;
    }, objectOutput({ guard: { type: 'string', enum: guards } }), true);
    const path = changed[0];
    const mutation = { path, before: guard, after: 'if (false) {' };
    const contents = await editedText(base, mutation, sourceRoot, new Map(), false);
    assertTypeScriptSyntax(path, contents);
    await write(join(base.cwd, path), contents);
    const mutationPatch = await git(base.cwd, 'diff', '--no-ext-diff', '--binary', '--', path);
    if (!mutationPatch) throw new Error('Empty mutation patch');
    return { ...prior, mutationPatch, mutationReason: 'Disables the reference condition ' + guard.trim() };
  }
  const { mutation, contents, mutationReason } = await ask(config, 'mutation repair writer', `
${instruction(assignment)}
Preserve the reference solution. Change one executable behavior introduced in the patch so that
an acceptance assertion detects it. Preserve existing methods, imports, and test collection.
Return mutation with path, before, after, and a top-level mutationReason. Pick a short literal
from one added executable line. Copy the text exactly, without the diff's leading plus sign.
<reference_patch>\n${prior.patch.slice(0, 6500)}\n</reference_patch>
<failure>\n${failure.slice(0, 2000)}\n</failure>
<failed_mutation>\n${prior.mutationPatch.slice(0, 2000)}\n</failed_mutation>
${anchors.length ? 'Choose before from these exact executable lines: ' + JSON.stringify(anchors) : ''}
`, { base }, async result => {
    const mutation = edit(result.mutation, 'mutation');
    if (!changed.includes(mutation.path) || !prior.patch.split('\n').some(line =>
      /^\+\s*[^+/\s]/.test(line) && line.slice(1).includes(mutation.before))) {
      throw new Error('Mutation must replace executable code added by the reference patch');
    }
    const contents = await editedText(base, mutation, sourceRoot, new Map(), false);
    assertTypeScriptSyntax(mutation.path, contents);
    return { mutation, contents, mutationReason: readText(result, 'mutationReason') };
  }, objectOutput({ mutation: anchors.length ? objectOutput({
    path: { type: 'string', enum: changed }, before: { type: 'string', enum: anchors }, after: { type: 'string' },
  }) : editOutput, mutationReason: textOutput }), true);
  await write(join(base.cwd, mutation.path), contents);
  const mutationPatch = await git(base.cwd, 'diff', '--no-ext-diff', '--binary', '--', mutation.path);
  if (!mutationPatch) throw new Error('Empty mutation patch');
  return { ...prior, mutationPatch, mutationReason };
}

export async function writeSolution(config: ModelConfig, base: Source, assignment: Assignment, sourceRoot: string): Promise<Solution> {
  const classicSchemas = sourceRoot + '/v4/classic/schemas.ts';
  const api = assignment.apis.join(' ');
  const trimOption = promisesTrimOption(assignment);
  const simple = /\bcountIssuesByCode\(/.test(api) ? {
    path: sourceRoot + '/v4/classic/errors.ts',
    guidance: 'Return only the loop that counts error.issues by issue.code in counts. Both variables are already declared. Do not return from the loop or declare a function.',
    make: (code: string, output: string) => '\nexport function countIssuesByCode(error: Pick<core.$ZodError, "issues">): Record<string, number> {\n' +
      '  const counts: Record<string, number> = {};\n' + code.split('\n').map(line => '  ' + line).join('\n') +
      '\n  return ' + output + ';\n}\n',
    expected: 'counts', incorrect: '{}',
  } : /\bcollapseWhitespace\(/.test(api) ? {
    path: classicSchemas,
    guidance: 'Return just a TypeScript expression using the existing string variable value that collapses every whitespace run, preserving one space at either edge. The factory implements the trim option when the assignment promises it. Do not trim in the expression. No arrow function or return statement.',
    make: (_code: string, output: string) => trimOption ?
      '  inst.collapseWhitespace = (options) => inst.overwrite((value) => {\n' +
      '    const collapsed = ' + output + ';\n    return options?.trim ? collapsed.trim() : collapsed;\n  });\n' :
      '  inst.collapseWhitespace = () => inst.overwrite((value) => ' + output + ');\n',
    expected: '', incorrect: 'value',
  } : /\bgetById\(/.test(api) ? {
    path: sourceRoot + '/v4/core/registries.ts',
    guidance: 'Return just a TypeScript expression using this and the existing string variable id. Use the existing registry id index. Do not mutate either map.',
    make: (_code: string, output: string) => '  getById(id: string): Schema | undefined {\n    return ' + output + ';\n  }\n\n',
    expected: '', incorrect: 'undefined',
  } : undefined;
  if (simple && base.files.has(simple.path)) {
    const position = simple.path === classicSchemas ? await declarationLine(base, simple.path, 'inst.trim =') : 1;
    const excerpt = await sourceExcerpt('base', base, simple.path, position, 77);
    const registry = /\bgetById\(/.test(api);
    const code = registry ? await ask(config, 'solution writer', `
${instruction(assignment)}
Which existing registry field maps string metadata IDs to Schema? Inspect this pinned class and
return only the field name in the map field. The factory will generate the lookup using .get(id).
${excerpt}
`, { base }, result => {
      const field = readText(result, 'map');
      if (!new RegExp('\\b' + field + ': Map<string, Schema>').test(excerpt)) {
        throw new Error('Choose the Map<string, Schema> field');
      }
      return 'this.' + field + '.get(id)';
    }, objectOutput({ map: { type: 'string', enum: ['_map', '_idmap'] } }), true) : await ask(config, 'solution writer', `
${instruction(assignment)}
${simple.guidance}
Here is the pinned implementation:
${excerpt}
Return JSON with one field named code. Keep it brief.
`, { base }, result => {
      const value = readText(result, 'code').trim().replace(/;$/, '');
      if (simple.expected && /\b(?:const|let|var)\s+counts\b|\breturn\s+/.test(value)) {
        throw new Error('The factory already declares and returns counts. Supply only statements that update it.');
      }
      return value;
    }, objectOutput({ code: textOutput }), true);
    const variant = (value: string) => simple.make(simple.expected ? code.replace(/;?$/, ';') : code, value);
    const reference = variant(simple.expected || code);
    const mutant = variant(simple.incorrect);
    const original = (await readFile(join(base.cwd, simple.path), 'utf8')).replaceAll('\r\n', '\n');
    const edits = new Map<string, string>();
    let contents: string;
    if (simple.path === classicSchemas) {
      const declaration = '  trim(): this;';
      const implementation = '  inst.trim = () => inst.check(checks.trim());';
      edits.set(simple.path, await editedText(base, {
        path: simple.path, before: declaration, after: '  collapseWhitespace(' +
          (trimOption ? 'options?: { trim?: boolean }' : '') + '): this;\n' + declaration,
      }, sourceRoot, edits, false));
      contents = await editedText(base, {
        path: simple.path, before: implementation, after: reference + implementation,
      }, sourceRoot, edits, false);
    } else if (simple.expected) {
      contents = original + reference;
    } else {
      const anchor = '  has(schema: Schema): boolean {';
      contents = await editedText(base, { path: simple.path, before: anchor, after: reference + anchor }, sourceRoot, edits, false);
    }
    if (reference === mutant) throw new Error('Reference output is identical to the deliberately incorrect output');
    assertTypeScriptSyntax(simple.path, contents);
    await write(join(base.cwd, simple.path), contents);
    await git(base.cwd, 'add', '--', simple.path);
    const patch = await git(base.cwd, 'diff', '--cached', '--no-ext-diff', '--binary', 'HEAD');
    const mutated = contents.replace(reference, () => mutant);
    assertTypeScriptSyntax(simple.path, mutated);
    await write(join(base.cwd, simple.path), mutated);
    const mutationPatch = await git(base.cwd, 'diff', '--no-ext-diff', '--binary', '--', simple.path);
    if (!patch || !mutationPatch) throw new Error('Expected nonempty reference and mutation patches');
    return { patch, mutationPatch, mutationReason: 'Substitutes an incorrect output: ' + simple.incorrect };
  }
  const method = arrayMethod(assignment);
  if (method && base.files.has(classicSchemas)) {
    const start = await declarationLine(base, classicSchemas, 'export interface ZodArray<');
    const excerpt = await sourceExcerpt('base', base, classicSchemas, start, 30);
    const { declaration, implementation } = await ask(config, 'solution writer', `
${instruction(assignment)}
Return JSON with parameters, returnType, and initializer. The factory supplies the method name,
outer parameter parentheses, assignment, and semicolons. For parameters give only the text inside
the interface method's parameter list, such as "selector: (value: core.output<T>) => unknown".
For returnType give only the signature's return type, such as "this". For initializer give the
right side of the constructor assignment, beginning with its arrow function parameters, such as
"(selector) => inst.superRefine((items, ctx) => { ... })".
Use this pinned source excerpt:
${excerpt}
No imports or file copies. Preserve this design: inst.superRefine((items, ctx) => { ... }) returns
the same schema type with the additional validation. The callback receives parsed items inferred from T.
For a custom issue, use ctx.addIssue({ code: "custom", path: [index], message: "..." }).
Use braces for control-flow bodies. Keep the implementation to at most 25 lines.
${method === 'uniqueBy' ? 'Call selector(item) with only the parsed item. Do not pass the index or array.' : ''}
`, { base }, result => {
      const parameters = readText(result, 'parameters').trim();
      const returnType = readText(result, 'returnType').trim().replace(/;$/, '');
      const initializer = readText(result, 'initializer').trim().replace(/;$/, '');
      if (parameters.includes('\n') || returnType.includes('\n') ||
          !initializer.startsWith('(') || !initializer.includes('=>') || initializer.split('\n').length > 25) {
        throw new Error('Expected one parameter list and an arrow initializer. Received ' + JSON.stringify(result).slice(0, 400));
      }
      const declaration = `${method}(${parameters}): ${returnType};`;
      const implementation = `inst.${method} = ${initializer};`;
      assertTypeScriptSyntax(classicSchemas, `interface ZodArray<T> { ${declaration} }\n${implementation}`);
      return { declaration, implementation };
    }, objectOutput({ parameters: textOutput, returnType: textOutput, initializer: textOutput }), true);
    const declarationTail = '  unwrap(): T;\n}\nexport const ZodArray:';
    const constructorTail = '  inst.unwrap = () => inst.element;\n});\n\nexport function array<';
    const edits = new Map<string, string>();
    edits.set(classicSchemas, await editedText(base, {
      path: classicSchemas, before: declarationTail, after: '  ' + declaration + '\n' + declarationTail,
    }, sourceRoot, edits, false));
    const contents = await editedText(base, {
      path: classicSchemas, before: constructorTail, after: '  ' + implementation + '\n' + constructorTail,
    }, sourceRoot, edits, false);
    assertTypeScriptSyntax(classicSchemas, contents);
    const sha = (await git(base.cwd, 'rev-parse', 'HEAD')).trim();
    const mutationWork = join(base.cwd, '..', 'mutation-writer');
    await checkout(mutationWork, base.cwd, sha);
    await write(join(base.cwd, classicSchemas), contents);
    await git(base.cwd, 'add', '--', classicSchemas);
    const patch = await git(base.cwd, 'diff', '--cached', '--no-ext-diff', '--binary', 'HEAD');
    return repairMutation(config, await Source.open(mutationWork), assignment, sourceRoot,
      { patch, mutationPatch: '', mutationReason: '' }, 'Select a mutation for the new runtime behavior.');
  }
  const schemaType = assignment.apis.map(api => /^\s*(Zod[A-Z]\w*)\./.exec(api)?.[1]).find(Boolean);
  const isObjectFeature = assignment.apis.some(api => /ZodObject|z\.object/.test(api)) && base.files.has(classicSchemas);
  const isRenameFeature = isObjectFeature && assignment.apis.some(api => api.includes('.renameKey'));
  const receiver = isObjectFeature ? 'ZodObject' : schemaType;
  const receiverSource = receiver && base.files.has(classicSchemas);
  const sourceFile = receiverSource ? classicSchemas : assignment.baseEvidence.find(path =>
    path.startsWith(sourceRoot + '/') && path.endsWith('.ts') && !testPath.test(path));
  const start = receiverSource ? await declarationLine(base, classicSchemas, `export interface ${receiver}`) : 1;
  const excerpt = sourceFile ? await sourceExcerpt('base', base, sourceFile, start, receiverSource ? 120 : 55) : '';
  const declarationAnchor = isObjectFeature && /^\d+: (  keyof\(\): .*;)$/m.exec(excerpt)?.[1];
  const implementationAnchor = isObjectFeature && /^\d+: (  inst\.omit = .*;)$/m.exec(excerpt)?.[1];
  const { edits, changedFiles, proposedMutation } = await ask(config, 'solution writer', `
Implement this feature using only the clean base and assignment.
${instruction(assignment)}
${excerpt ? `The tracked implementation below includes line numbers for reference. Copy from it without the line numbers:\n${excerpt}` : ''}
${isObjectFeature ? 'This source uses the ZodObject constructor to assign methods on inst. Add only a method signature ending in a semicolon to the ZodObject interface. Add the executable method inside the constructor beside inst.extend or inst.omit. Use the existing inst.clone pattern if the method must return a new object while preserving its configuration.' : ''}
${declarationAnchor && implementationAnchor ? `For a new object method, use these exact before strings for the declaration and implementation insertions:
${JSON.stringify(declarationAnchor)}
${JSON.stringify(implementationAnchor)}
Each after string starts with its unchanged before string, then a newline and the new code. The leading indentation is two spaces.` : ''}
${isRenameFeature ? 'Begin the executable constructor change with the exact line "  inst.renameKey = (from, to) => {" and end with "  };". Keep exact own-key checks, remove the old key, and use the existing inst.clone pattern. In the interface declare generic type parameters for any keys used as types. Value parameter names are not types. Mutate only the new method’s runtime behavior.' : ''}
Read all existing production files you intend to change. Return JSON {"edits":[{"path":"...",
"before":"unique literal copied exactly from current file without line numbers",
"after":"replacement text"}],"mutation":{"path":"...","before":"unique literal in your finished
reference implementation","after":"deliberately incorrect replacement"},"mutationReason":"what
specific documented behavior is wrong with the mutation"}.
Use only production .ts files under ${sourceRoot}. Edits apply in order. For a new file use
an empty before string. Preserve formatting. Keep the change focused. The mutation must preserve
imports, exports, and collection and change a specific branch or result, while leaving the rest
of the feature in place. Do not modify tooling, grading, tests, or dependencies.
Use a small exact anchor for each edit, including the original indentation. For the mutation,
copy a small unique anchor from the finished reference implementation and change its behavior.
`, { base }, async result => {
    if (!Array.isArray(result.edits) || result.edits.length < 1 || result.edits.length > 30) {
      throw new Error('Expected an edits array containing 1 to 30 operations');
    }
    const edits = result.edits.map((operation, index) => edit(operation, `edits[${index}]`));
    const changedFiles = new Map<string, string>();
    for (const operation of edits) {
      changedFiles.set(operation.path, await editedText(base, operation, sourceRoot, changedFiles, true));
    }
    for (const [path, contents] of changedFiles) assertTypeScriptSyntax(path, contents);
    return { edits, changedFiles, proposedMutation: result };
  }, objectOutput({
    edits: { type: 'array', items: editOutput, minItems: 1, maxItems: 30 },
    mutation: editOutput, mutationReason: textOutput,
  }));
  const validateMutation = async (result: Record<string, unknown>) => {
    const mutation = edit(result.mutation, 'mutation');
    if (!mutation.before || !edits.some(operation => operation.path === mutation.path &&
        operation.after.includes(mutation.before) && !operation.before.includes(mutation.before))) {
      throw new Error('The mutation before string must match code introduced by a reference edit. Do not mutate an unchanged method or anchor.');
    }
    const mutatedContents = await editedText(base, mutation, sourceRoot, changedFiles, false);
    assertTypeScriptSyntax(mutation.path, mutatedContents);
    return { mutation, mutatedContents, mutationReason: readText(result, 'mutationReason') };
  };
  const { mutation, mutatedContents, mutationReason } = await validateMutation(proposedMutation).catch(error => {
    const reason = error instanceof Error ? error.message : String(error);
    console.log('  Repairing reference mutation:', reason);
    return ask(config, 'solution writer mutation repair', `
Write one intentionally incorrect change to code added by the reference solution.
${instruction(assignment)}
These are the exact replacement blocks from that finished solution:
${edits.map(operation => `<solution path="${operation.path}">\n${operation.after}\n</solution>`).join('\n')}
Return JSON with "mutation": {"path": "...", "before": "...", "after": "..."} and "mutationReason".
Copy one exact short literal from newly added runtime code in a replacement block, including any
necessary indentation. Use a different after string that changes the new behavior. Preserve runtime
collection and all existing methods. Leave the other parts of the feature in place.
${isRenameFeature ? 'A focused mutation can return the original schema for a successful rename and leave both key checks intact.' : ''}
Correct this earlier mutation error: ${reason}
`, { base }, validateMutation, objectOutput({ mutation: editOutput, mutationReason: textOutput }));
  });
  await Promise.all([...changedFiles].map(([path, contents]) => write(join(base.cwd, path), contents)));
  await git(base.cwd, 'add', '--', ...changedFiles.keys());
  const patch = await git(base.cwd, 'diff', '--cached', '--no-ext-diff', '--binary', 'HEAD');
  if (!patch) throw new Error('Empty reference patch');
  await write(join(base.cwd, mutation.path), mutatedContents);
  const mutationPatch = await git(base.cwd, 'diff', '--no-ext-diff', '--binary', '--', mutation.path);
  if (!mutationPatch) throw new Error('Empty mutation patch');
  return { patch, mutationPatch, mutationReason };
}
