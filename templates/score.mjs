import { readFileSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';

const read = path => JSON.parse(readFileSync(path, 'utf8'));
const [reportPath, exitStatus, root = '/app', testsDir = '/tests', logs = '/logs/verifier'] = process.argv.slice(2);
const results = { status: 'ok', reward: null, feature: [], regressions: [] };

function score() {
  const plan = read(join(testsDir, 'fail_to_pass.json'));
  const regressions = read(join(testsDir, 'pass_to_pass.json'));
  const report = read(reportPath);
  const expectedFiles = [plan.file, ...regressions.files];
  const files = new Map(report.testResults.map(file => [relative(root, file.name).replaceAll('\\', '/'), file]));
  for (const path of expectedFiles) {
    const file = files.get(path);
    const outcomes = path === plan.file ? results.feature : results.regressions;
    for (const test of file?.assertionResults ?? []) {
      outcomes.push({
        file: path,
        id: path === plan.file ? test.title : test.fullName,
        status: test.status,
        failures: test.failureMessages ?? [],
      });
    }
  }
  const regressionFailed = results.regressions.some(test => test.status === 'failed');
  if (regressionFailed) results.reward = 0;
  if (files.size !== expectedFiles.length || expectedFiles.some(path => {
    const file = files.get(path);
    return !file?.assertionResults?.length || file.message ||
      (file.status === 'failed' && !file.assertionResults.some(test => test.status === 'failed'));
  })) throw new Error('A selected test file failed to collect or an unexpected file ran');
  if (results.feature.length !== plan.tests.length ||
      new Set(results.feature.map(test => test.id)).size !== plan.tests.length ||
      results.feature.some(test => !plan.tests.includes(test.id))) {
    throw new Error('Unexpected feature test inventory');
  }
  if (regressions.tests &&
      JSON.stringify(results.regressions.map(test => [test.file, test.id]).sort()) !==
      JSON.stringify(regressions.tests)) {
    throw new Error('Regression test inventory differs from the clean base');
  }
  const tests = [...results.feature, ...results.regressions];
  if (tests.some(test => !['passed', 'failed'].includes(test.status))) throw new Error('Skipped or pending tests');
  const failed = tests.filter(test => test.status === 'failed').length;
  const mocha = report.framework === 'mocha';
  const expectedExit = mocha ? Math.min(255, failed) : Number(failed > 0);
  const runnerLog = join(logs, mocha ? 'mocha.log' : 'vitest.log');
  if (report.numTotalTests !== tests.length || report.numFailedTests !== failed ||
      (Number(exitStatus) !== expectedExit && !(mocha && failed > 0 && Number(exitStatus) === 1)) ||
      /Vitest caught .*unhandled error|Unhandled (?:Error|Rejection)|Failed Suites|Failed Suites \d+/i
        .test(readFileSync(runnerLog, 'utf8'))) {
    throw new Error('Test runner exited inconsistently or reported a suite-level error');
  }
  results.reward = regressionFailed ? 0 :
    results.feature.filter(test => test.status === 'passed').length / plan.tests.length;
}

try {
  score();
} catch (error) {
  results.status = 'collection_error';
  results.error = error.message;
}
writeFileSync(`${logs}/outcomes.json`, JSON.stringify(results, null, 2) + '\n');
if (results.reward !== null) writeFileSync(`${logs}/reward.txt`, String(results.reward) + '\n');
