const { writeFileSync } = require('node:fs');
const { resolve } = require('node:path');

module.exports = class FactoryReporter {
  constructor(runner) {
    const suites = new Map();
    const hookErrors = [];
    const record = (test, status, failure) => {
      const name = resolve('/app', test.file);
      const file = suites.get(name) ?? { name, status: 'passed', message: '', assertionResults: [] };
      if (status === 'failed') file.status = 'failed';
      file.assertionResults.push({ title: test.title, fullName: test.fullTitle(), status,
        failureMessages: failure ? [failure.stack ?? String(failure)] : [] });
      suites.set(name, file);
    };
    runner.on('pass', test => record(test, 'passed'));
    runner.on('pending', test => record(test, 'pending'));
    runner.on('fail', (test, error) => {
      if (test.type === 'hook' || !test.file) hookErrors.push(error.stack ?? String(error));
      else record(test, 'failed', error);
    });
    runner.on('end', () => {
      const testResults = [...suites.values()];
      if (hookErrors.length) testResults.push({
        name: '/app/__mocha_hook_error__', status: 'failed', message: hookErrors.join('\n'), assertionResults: [],
      });
      writeFileSync(process.env.FACTORY_REPORT, JSON.stringify({
        framework: 'mocha', testResults, numTotalTests: runner.stats.tests, numFailedTests: runner.stats.failures,
      }));
    });
  }
};
