import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { detectNode, repositoryRequest } from '../src/repository.ts';

test('canonicalizes a public GitHub URL and retains the selected ref', () => {
  assert.deepEqual(repositoryRequest('https://github.com/Axios/Axios.git', 'v1.8.4'), {
    url: 'https://github.com/axios/axios', id: 'axios/axios', ref: 'v1.8.4',
  });
});

test('rejects non-GitHub, private hosts, credentials, alternate ports and ref injection', () => {
  for (const url of [
    'https://localhost/a/b', 'https://127.0.0.1/a/b', 'https://169.254.169.254/a/b',
    'https://github.com.evil.test/a/b', 'https://github.com@127.0.0.1/a/b',
    'https://secret@github.com/a/b', 'https://github.com:443/a/b', 'file:///a/b',
    'http://github.com/a/b', 'https://github.com/a/b?return=http://localhost',
    'https://github.com/a/b/../c', 'https://github.com/a/%2e%2e',
  ]) assert.throws(() => repositoryRequest(url, 'HEAD'), /public HTTPS GitHub/);
  for (const ref of ['--upload-pack=evil', '../main', 'foo^{}', 'a//b', 'a\nb']) {
    assert.throws(() => repositoryRequest('https://github.com/a/b', ref), /simple tag/);
  }
});

test('detects a locked Mocha library and rejects untrusted dependency origins', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'factory-adapter-test-'));
  try {
    const pkg = { license: 'MIT', devDependencies: { mocha: '^10.0.0' }, scripts: { test: 'mocha test/*.js' } };
    const lock = { lockfileVersion: 3, packages: { '': {}, 'node_modules/mocha': {
      resolved: 'https://registry.npmjs.org/mocha/-/mocha-10.2.0.tgz', integrity: 'sha512-abc=',
    } } };
    await writeFile(join(directory, 'package.json'), JSON.stringify(pkg));
    await writeFile(join(directory, 'package-lock.json'), JSON.stringify(lock));
    await mkdir(join(directory, 'test'));
    await writeFile(join(directory, 'test/index.js'), '');
    const files = ['package.json', 'package-lock.json', 'lib/index.js', 'test/index.js'];
    const profile = await detectNode(directory, files);
    assert.equal(profile.language, 'JavaScript');
    assert.equal(profile.runner, 'mocha');
    assert.equal(profile.build, null);
    assert.match(profile.install, /^npm ci --ignore-scripts/);
    await assert.rejects(detectNode(directory, files.filter(file => file !== 'package-lock.json')), /package-lock/);
    lock.packages['node_modules/mocha'].resolved = 'https://169.254.169.254/mocha.tgz';
    await writeFile(join(directory, 'package-lock.json'), JSON.stringify(lock));
    await assert.rejects(detectNode(directory, files), /integrity-pinned registry/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('scores the Mocha failure-count exit code and rejects an inconsistent process exit', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'factory-score-test-'));
  try {
    const setup = {
      'fail_to_pass.json': { file: 'feature.test.mjs', tests: ['first', 'second'] },
      'pass_to_pass.json': { files: ['existing.js'] },
      'report.json': { framework: 'mocha', numTotalTests: 3, numFailedTests: 2, testResults: [
        { name: join(directory, 'feature.test.mjs'), status: 'failed', assertionResults: ['first', 'second'].map(title => ({
          title, status: 'failed', failureMessages: ['AssertionError: FACTORY_FEATURE_ABSENT'],
        })) },
        { name: join(directory, 'existing.js'), status: 'passed',
          assertionResults: [{ title: 'regression', fullName: 'regression', status: 'passed' }] },
      ] },
    };
    await Promise.all(Object.entries(setup).map(([path, document]) =>
      writeFile(join(directory, path), JSON.stringify(document))));
    await writeFile(join(directory, 'mocha.log'), '');
    for (const [exit, expected] of [['2', 'ok'], ['0', 'collection_error']]) {
      const execution = spawnSync(process.execPath, ['templates/score.mjs', join(directory, 'report.json'),
        exit, directory, directory, directory], { encoding: 'utf8' });
      assert.equal(execution.status, 0, execution.stderr);
      const outcomes = JSON.parse(await readFile(join(directory, 'outcomes.json'), 'utf8'));
      assert.equal(outcomes.status, expected);
      assert.equal(outcomes.reward, expected === 'ok' ? 0 : null);
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
